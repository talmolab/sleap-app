/**
 * Per-video export settings for the focused video: start/end/fps, output scale
 * (a percentage, with the pixel size it gives), background, and whether frames
 * without instances are written.
 * All settings are per-video (design); edits dispatch to the dialog's reducer.
 */
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  CLIP_SCALE_MIN,
  CLIP_SCALE_MAX,
  clampClipScale,
  computeClipOutputDimensions,
  type ClipBackground,
  type ClipConfig,
} from "@/lib/videoExport";

interface ClipSettingsProps {
  config: ClipConfig;
  disabled?: boolean;
  onRange: (start: number, end: number) => void;
  onFps: (fps: number) => void;
  onScale: (scale: number) => void;
  onBackground: (bg: ClipBackground) => void;
  onIncludeUnlabeled: (include: boolean) => void;
}

export function ClipSettings({
  config,
  disabled,
  onRange,
  onFps,
  onScale,
  onBackground,
  onIncludeUnlabeled,
}: ClipSettingsProps) {
  const len = config.video.shape?.[0] ?? 0;
  const maxIdx = Math.max(0, len - 1);
  const srcW = config.video.shape?.[2] ?? 0;
  const srcH = config.video.shape?.[1] ?? 0;
  const outSize =
    srcW && srcH ? computeClipOutputDimensions(srcW, srcH, clampClipScale(config.scale)) : null;
  return (
    <div className="grid grid-cols-2 gap-3">
      <div className="space-y-1">
        <Label htmlFor="clip-start">Start frame</Label>
        <Input
          id="clip-start"
          type="number"
          min={0}
          max={maxIdx}
          value={config.start}
          onChange={(e) => {
            const v = parseInt(e.target.value, 10);
            if (Number.isFinite(v)) onRange(v, config.end);
          }}
          disabled={disabled}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="clip-end">End frame</Label>
        <Input
          id="clip-end"
          type="number"
          min={0}
          max={maxIdx}
          value={config.end}
          onChange={(e) => {
            const v = parseInt(e.target.value, 10);
            if (Number.isFinite(v)) onRange(config.start, v);
          }}
          disabled={disabled}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="clip-fps">Frame rate (fps)</Label>
        <Input
          id="clip-fps"
          type="number"
          min={1}
          value={config.fps}
          onChange={(e) => {
            const v = parseFloat(e.target.value);
            if (Number.isFinite(v)) onFps(v);
          }}
          disabled={disabled}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="clip-scale">Scale (%)</Label>
        <Input
          id="clip-scale"
          type="number"
          min={CLIP_SCALE_MIN * 100}
          max={CLIP_SCALE_MAX * 100}
          step={5}
          value={+(config.scale * 100).toFixed(1)}
          onChange={(e) => {
            const v = parseFloat(e.target.value);
            if (Number.isFinite(v)) onScale(v / 100);
          }}
          disabled={disabled}
          aria-describedby="clip-scale-size"
        />
        <p id="clip-scale-size" className="text-xs text-muted-foreground">
          {outSize
            ? `${outSize.width} × ${outSize.height} px${srcW !== outSize.width || srcH !== outSize.height ? ` (from ${srcW} × ${srcH})` : ""}`
            : "\u00a0"}
        </p>
      </div>
      <div className="space-y-1">
        <Label htmlFor="clip-background">Background</Label>
        <Select
          value={config.background}
          onValueChange={(v) => onBackground(v as ClipBackground)}
          disabled={disabled}
        >
          <SelectTrigger id="clip-background" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="original">Original video</SelectItem>
            <SelectItem value="black">Black</SelectItem>
            <SelectItem value="white">White</SelectItem>
            <SelectItem value="grey">Grey</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <label
        htmlFor="clip-include-unlabeled"
        className="col-span-2 flex items-start gap-2 text-sm"
        title="When off, only frames with labeled or predicted instances are written. When on, every frame in the range is written, with overlays where there are instances."
      >
        <Checkbox
          id="clip-include-unlabeled"
          checked={config.includeUnlabeled}
          onCheckedChange={(v) => onIncludeUnlabeled(v === true)}
          disabled={disabled}
          className="mt-0.5"
        />
        Include unlabeled frames in range
      </label>
    </div>
  );
}
