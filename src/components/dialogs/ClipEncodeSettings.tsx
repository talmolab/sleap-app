/**
 * H.264 encoder options for the Export Clips dialog (all clips), named after
 * the ffmpeg options they match: rate control (constant quantizer `-qp`, or a
 * target bitrate `-b:v`, VBR or CBR), key-frame interval (`-g`), profile
 * (`-profile:v`, level picked automatically) and the hardware/software encoder
 * choice, plus "Open when done". Choices this platform's encoder can't honor
 * are disabled with the reason. A summary says what the encoder will be asked
 * for, for the focused clip, with the equivalent ffmpeg options.
 */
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
  CLIP_H264_PROFILES,
  CLIP_KEYFRAME_MAX_S,
  CLIP_QP_MAX,
  CLIP_QP_MIN,
  DEFAULT_CLIP_ENCODE_OPTIONS,
  clipFfmpegEquivalent,
  describeClipEncoderSettings,
  formatBitrate,
  formatH264Level,
  type ClipBitrateMode,
  type ClipEncodeOptions,
  type ClipEncoderSettings,
  type ClipH264Profile,
  type ClipHardwareAcceleration,
  type ClipRateControl,
} from "@/lib/clipEncode";
import { cn } from "@/lib/utils";

/** What the encoder can do for the focused clip (null fields: still probing). */
export interface ClipEncoderCaps {
  qpSupported: boolean | null;
  profiles: Record<ClipH264Profile, boolean> | null;
}

interface ClipEncodeSettingsProps {
  options: ClipEncodeOptions;
  onOptions: (patch: Partial<ClipEncodeOptions>) => void;
  openWhenDone: boolean;
  onOpenWhenDone: (v: boolean) => void;
  caps: ClipEncoderCaps;
  /** What the focused clip will be encoded with, or null if unknown. */
  resolved: ClipEncoderSettings | null;
  /** The focused clip's output size and frame rate (for the ffmpeg line). */
  output: { width: number; height: number } | null;
  fps: number;
  disabled?: boolean;
}

function Field({
  id,
  label,
  hint,
  children,
  className,
}: {
  id: string;
  label: string;
  hint?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("space-y-1", className)}>
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

const PROFILE_LABELS: Record<ClipH264Profile, string> = {
  high: "High",
  main: "Main",
  baseline: "Baseline",
};

export function ClipEncodeSettings({
  options,
  onOptions,
  openWhenDone,
  onOpenWhenDone,
  caps,
  resolved,
  output,
  fps,
  disabled,
}: ClipEncodeSettingsProps) {
  const qpUnavailable = caps.qpSupported === false;
  const gop = Math.max(1, Math.round(options.keyFrameInterval * fps));

  return (
    <div className="space-y-3 border-t border-border pt-3">
      <div className="flex items-baseline gap-2">
        <h3 className="text-sm font-medium">Encoding (H.264, all clips)</h3>
        {resolved && (
          <span className="ml-auto truncate text-xs text-muted-foreground">
            {describeClipEncoderSettings(resolved)}
          </span>
        )}
      </div>

      <div className="grid grid-cols-2 gap-3">
        <Field id="clip-rate-control" label="Rate control" className="col-span-2">
          <Select
            value={options.rateControl}
            onValueChange={(v) => onOptions({ rateControl: v as ClipRateControl })}
            disabled={disabled}
          >
            <SelectTrigger id="clip-rate-control" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="qp">Constant quality (QP, -qp)</SelectItem>
              <SelectItem value="bitrate">Target bitrate (-b:v)</SelectItem>
            </SelectContent>
          </Select>
        </Field>

        {options.rateControl === "qp" && (
          <Field
            id="clip-qp"
            label={`Quantizer (${CLIP_QP_MIN}–${CLIP_QP_MAX})`}
            className="col-span-2"
            hint={
              qpUnavailable && resolved
                ? `This encoder can't hold a constant QP, so QP ${options.qp} sets the bitrate it typically needs: ${formatBitrate(resolved.bitrate)} (VBR).`
                : "Lower is sharper and larger: 18–23 looks clean, 0 is near-lossless. Same scale as x264's -crf, but every frame gets this QP."
            }
          >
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

        {options.rateControl === "bitrate" && (
          <>
            <Field id="clip-bitrate" label="Bitrate (Mbit/s)">
              <NumberInput
                id="clip-bitrate"
                min={CLIP_BITRATE_MIN_MBPS}
                max={CLIP_BITRATE_MAX_MBPS}
                step={0.5}
                value={options.bitrateMbps}
                onCommit={(v) => onOptions({ bitrateMbps: v ?? DEFAULT_CLIP_ENCODE_OPTIONS.bitrateMbps })}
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

        <Field
          id="clip-keyframes"
          label="Key frame every (s)"
          hint={options.keyFrameInterval === 0 ? "Every frame (-g 1)" : `GOP ${gop} frames at ${+fps.toFixed(3)} fps (-g ${gop})`}
        >
          <NumberInput
            id="clip-keyframes"
            min={0}
            max={CLIP_KEYFRAME_MAX_S}
            step={0.5}
            value={options.keyFrameInterval}
            onCommit={(v) => onOptions({ keyFrameInterval: v ?? DEFAULT_CLIP_ENCODE_OPTIONS.keyFrameInterval })}
            disabled={disabled}
          />
        </Field>
        <Field
          id="clip-profile"
          label="Profile (-profile:v)"
          hint={
            resolved
              ? resolved.profile !== options.profile
                ? `${PROFILE_LABELS[options.profile]} isn't supported by this encoder; using ${PROFILE_LABELS[resolved.profile]}. Level ${formatH264Level(resolved.level)} (automatic).`
                : `Level ${formatH264Level(resolved.level)} (automatic, from size, fps and bitrate)`
              : undefined
          }
        >
          <Select
            value={options.profile}
            onValueChange={(v) => onOptions({ profile: v as ClipH264Profile })}
            disabled={disabled}
          >
            <SelectTrigger id="clip-profile" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CLIP_H264_PROFILES.map((p) => {
                const unsupported = caps.profiles !== null && !caps.profiles[p];
                return (
                  <SelectItem key={p} value={p} disabled={unsupported && p !== options.profile}>
                    {PROFILE_LABELS[p]}
                    {unsupported ? " — not supported by this encoder" : ""}
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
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
        <label htmlFor="clip-open-when-done" className="flex items-end gap-2 pb-2 text-sm">
          <Checkbox
            id="clip-open-when-done"
            checked={openWhenDone}
            onCheckedChange={(v) => onOpenWhenDone(v === true)}
            disabled={disabled}
          />
          Open when done
        </label>

        {resolved && output && (
          <p className="col-span-2 break-words font-mono text-[11px] leading-snug text-muted-foreground">
            ≈ ffmpeg {clipFfmpegEquivalent(resolved, output, fps)}
          </p>
        )}
        <p className="col-span-2 text-xs text-muted-foreground">
          Clips are encoded by the browser's (or the system's) H.264 encoder, which always writes
          8-bit 4:2:0 (yuv420p) without B-frames. It has no CRF or speed presets.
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
    </div>
  );
}
