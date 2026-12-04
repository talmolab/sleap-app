/**
 * View panel: what changes while you look at a video — the intensity
 * histogram with LUT adjustment and colormap, rotation, and quick overlay
 * toggles.
 *
 * Lasting display preferences (line and marker style, palette, trails, the
 * magnifier and neighboring frames) live in Preferences ▸ Display and
 * Magnifier & trails; the links here open the window at the right setting,
 * so each is changed in one place.
 */

import { useAppStore } from "../../stores/appStore";
import { openPreferences, type OpenTarget } from "@/stores/preferencesStore";
import { COLORMAPS } from "../../lib/colormaps";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { QC_MODE_CHOICES } from "@/lib/instanceVisibility";
import { ChevronRight, Settings } from "lucide-react";
import { cn } from "@/lib/utils";
import { useState, useRef, useEffect, useCallback } from "react";
import type { ColorTarget } from "../../types";

/** A link that opens Preferences at a page or setting. */
function PrefsLink({ to, children }: { to: OpenTarget; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={() => openPreferences(to)}
      className="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-xs text-primary hover:bg-accent/60 hover:underline"
    >
      <Settings className="h-3 w-3 shrink-0" aria-hidden />
      {children}
    </button>
  );
}

/** Collapsible section with chevron indicator. */
function Section({
  title,
  defaultOpen = true,
  children,
}: {
  title: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="border-b border-border last:border-b-0">
      <button
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1 w-full px-2 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors"
      >
        <ChevronRight
          className={cn(
            "h-3 w-3 transition-transform",
            open && "rotate-90"
          )}
        />
        {title}
      </button>
      {open && <div className="px-2 pb-2 space-y-2">{children}</div>}
    </div>
  );
}

/** Toggle row with label and checkbox. */
function Toggle({
  label,
  storeKey,
  disabled = false,
}: {
  label: string;
  disabled?: boolean;
  storeKey:
    | "showInstances"
    | "showLabels"
    | "showEdges"
    | "showTrackScore"
    | "showMeanNodeScore"
    | "showBboxes"
    | "showCentroids"
    | "showPoseBboxes"
    | "poseBboxIncludePredicted"
    | "showNonVisibleNodes";
}) {
  const value = useAppStore((s) => s[storeKey]) as boolean;
  const toggle = useAppStore((s) => s.toggle);
  const bumpOverlay = useAppStore((s) => s.bumpOverlayVersion);

  return (
    <label
      className={cn(
        "flex items-center gap-2 text-xs text-foreground",
        disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"
      )}
    >
      <input
        type="checkbox"
        checked={value}
        disabled={disabled}
        onChange={() => {
          toggle(storeKey);
          bumpOverlay();
        }}
        className="accent-primary h-3.5 w-3.5"
      />
      {label}
    </label>
  );
}

/**
 * Settings for View ▸ Show Boxes Around Poses, shown while it's on: padding,
 * whether predictions get boxes, and a way to save the shown boxes.
 */
function PoseBboxControls() {
  const show = useAppStore((s) => s.showPoseBboxes);
  const padding = useAppStore((s) => s.poseBboxPadding);
  const set = useAppStore((s) => s.set);
  const labels = useAppStore((s) => s.labels);
  useAppStore((s) => s.overlayVersion); // recheck for drawn boxes after edits
  const [draft, setDraft] = useState(String(padding));
  useEffect(() => setDraft(String(padding)), [padding]);
  if (!show) return null;

  const hasDrawnBoxes = !!labels?.labeledFrames.some((lf) => lf.bboxes.some((b) => !b.isPredicted));
  const commit = () => {
    const n = Number(draft);
    const value = Number.isFinite(n) && n > 0 ? n : 0;
    set("poseBboxPadding", value);
    setDraft(String(value));
  };

  return (
    <div className="ml-5 space-y-1.5 text-xs">
      <label className="flex items-center justify-between gap-2">
        <span className="text-muted-foreground">Padding (px)</span>
        <input
          type="number"
          min={0}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === "Enter" && commit()}
          className="h-6 w-16 rounded border bg-background px-1 text-right"
          aria-label="Padding of boxes around poses, in pixels"
        />
      </label>
      <Toggle label="Include predictions" storeKey="poseBboxIncludePredicted" />
      {hasDrawnBoxes && (
        <p className="text-muted-foreground">
          This project has drawn boxes, so a box detector trains on those (sleap-nn&apos;s
          &quot;auto&quot; box source), not on these.
        </p>
      )}
      <Button
        variant="outline"
        size="sm"
        className="h-6 w-full text-xs"
        disabled={!labels}
        onClick={() => set("bboxFromPosesOpen", true)}
      >
        Make Shown Boxes Real…
      </Button>
    </div>
  );
}

/** Label-QC display-mode selector. Overwrites the per-instance visibility
 *  columns while a non-manual mode is active (see useQcVisibility). Built from
 *  QC_MODE_CHOICES so it can never drift from the View-menu submenu. */
function DisplayModeSelect() {
  const qcDisplayMode = useAppStore((s) => s.qcDisplayMode);
  const setQcDisplayMode = useAppStore((s) => s.setQcDisplayMode);

  return (
    <div className="space-y-1">
      <span className="text-xs text-muted-foreground">Display</span>
      <Select
        value={qcDisplayMode}
        onValueChange={(v) => setQcDisplayMode(v as typeof qcDisplayMode)}
      >
        <SelectTrigger size="sm" className="h-7 text-xs w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {QC_MODE_CHOICES.map(([label, mode]) => (
            <SelectItem key={mode} value={mode}>
              {label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

const HIST_WIDTH = 200;
const HIST_HEIGHT = 60;

/** Intensity histogram with draggable LUT min/max handles. */
function IntensityHistogram() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const histogram = useAppStore((s) => s.frameHistogram);
  const lutMin = useAppStore((s) => s.lutMin);
  const lutMax = useAppStore((s) => s.lutMax);
  const set = useAppStore((s) => s.set);

  const [dragging, setDragging] = useState<"min" | "max" | null>(null);

  // Draw histogram with LUT range overlay
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.clearRect(0, 0, HIST_WIDTH, HIST_HEIGHT);

    if (!histogram) {
      ctx.fillStyle = "rgba(128, 128, 128, 0.3)";
      ctx.fillRect(0, 0, HIST_WIDTH, HIST_HEIGHT);
      return;
    }

    // Find max count for normalization (skip 0 and 255 which are often outliers)
    let maxCount = 0;
    for (let i = 1; i < 255; i++) {
      if (histogram[i] > maxCount) maxCount = histogram[i];
    }
    if (maxCount === 0) maxCount = 1;

    // Draw outside-range shading
    const minX = (lutMin / 255) * HIST_WIDTH;
    const maxX = (lutMax / 255) * HIST_WIDTH;
    ctx.fillStyle = "rgba(0, 0, 0, 0.4)";
    ctx.fillRect(0, 0, minX, HIST_HEIGHT);
    ctx.fillRect(maxX, 0, HIST_WIDTH - maxX, HIST_HEIGHT);

    // Draw histogram bars
    const barWidth = HIST_WIDTH / 256;
    for (let i = 0; i < 256; i++) {
      const h = Math.min((histogram[i] / maxCount) * HIST_HEIGHT, HIST_HEIGHT);
      const x = (i / 255) * HIST_WIDTH;
      const inRange = i >= lutMin && i <= lutMax;
      ctx.fillStyle = inRange ? "rgba(180, 180, 255, 0.7)" : "rgba(100, 100, 100, 0.5)";
      ctx.fillRect(x, HIST_HEIGHT - h, barWidth + 0.5, h);
    }

    // Draw LUT min/max lines
    ctx.strokeStyle = "#ff6b6b";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(minX, 0);
    ctx.lineTo(minX, HIST_HEIGHT);
    ctx.stroke();

    ctx.strokeStyle = "#4ecdc4";
    ctx.beginPath();
    ctx.moveTo(maxX, 0);
    ctx.lineTo(maxX, HIST_HEIGHT);
    ctx.stroke();
  }, [histogram, lutMin, lutMax]);

  const getIntensityFromX = useCallback((clientX: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return 0;
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    return Math.round(Math.max(0, Math.min(255, (x / rect.width) * 255)));
  }, []);

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    const intensity = getIntensityFromX(e.clientX);
    const distToMin = Math.abs(intensity - lutMin);
    const distToMax = Math.abs(intensity - lutMax);
    setDragging(distToMin <= distToMax ? "min" : "max");
  }, [lutMin, lutMax, getIntensityFromX]);

  useEffect(() => {
    if (!dragging) return;

    const handleMove = (e: MouseEvent) => {
      const intensity = getIntensityFromX(e.clientX);
      if (dragging === "min") {
        set("lutMin", Math.min(intensity, lutMax - 1));
      } else {
        set("lutMax", Math.max(intensity, lutMin + 1));
      }
    };

    const handleUp = () => setDragging(null);

    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleUp);
    return () => {
      window.removeEventListener("mousemove", handleMove);
      window.removeEventListener("mouseup", handleUp);
    };
  }, [dragging, lutMin, lutMax, set, getIntensityFromX]);

  return (
    <div className="space-y-2">
      <canvas
        ref={canvasRef}
        width={HIST_WIDTH}
        height={HIST_HEIGHT}
        className="w-full rounded border border-border cursor-ew-resize"
        style={{ height: HIST_HEIGHT }}
        onMouseDown={handleMouseDown}
      />
      <div className="flex items-center gap-2">
        <div className="flex items-center gap-1">
          <span className="text-[10px] text-muted-foreground">Min</span>
          <input
            type="number"
            min={0}
            max={254}
            value={lutMin}
            onChange={(e) => set("lutMin", Math.min(Number(e.target.value) || 0, lutMax - 1))}
            className="w-12 h-6 text-xs tabular-nums bg-background border border-border rounded px-1 text-foreground"
          />
        </div>
        <div className="flex items-center gap-1">
          <span className="text-[10px] text-muted-foreground">Max</span>
          <input
            type="number"
            min={1}
            max={255}
            value={lutMax}
            onChange={(e) => set("lutMax", Math.max(Number(e.target.value) || 255, lutMin + 1))}
            className="w-12 h-6 text-xs tabular-nums bg-background border border-border rounded px-1 text-foreground"
          />
        </div>
        <Button
          variant="subtle"
          size="xs"
          className="ml-auto text-[10px] h-6"
          onClick={() => {
            set("lutMin", 0);
            set("lutMax", 255);
          }}
        >
          Reset
        </Button>
      </div>
    </div>
  );
}

/** Colormap gradient swatch. */
function ColormapSwatch({ name }: { name: string }) {
  const lut = COLORMAPS[name];
  if (!lut) {
    // Grayscale
    return (
      <div
        className="w-16 h-3 rounded-sm border border-border"
        style={{ background: "linear-gradient(to right, #000, #fff)" }}
      />
    );
  }
  // Sample 8 evenly spaced colors
  const stops = Array.from({ length: 8 }, (_, i) => {
    const idx = Math.round((i / 7) * 255);
    const c = lut[idx];
    return `rgb(${c[0]},${c[1]},${c[2]})`;
  });
  return (
    <div
      className="w-16 h-3 rounded-sm border border-border"
      style={{ background: `linear-gradient(to right, ${stops.join(", ")})` }}
    />
  );
}

const ROTATIONS = [0, 90, 180, 270] as const;

const COLOR_TARGETS: { value: ColorTarget; label: string }[] = [
  { value: "auto", label: "Auto (Node / Track)" },
  { value: "instance", label: "Instance" },
  { value: "track", label: "Track" },
  { value: "node", label: "Node" },
  { value: "edge", label: "Edge" },
];

/**
 * What gets a distinct color. Kept here rather than in Preferences: it isn't
 * saved, and which works best depends on the project (tracks or not).
 */
function ColorBySelect() {
  const distinctlyColor = useAppStore((s) => s.distinctlyColor);
  const set = useAppStore((s) => s.set);
  const bumpOverlay = useAppStore((s) => s.bumpOverlayVersion);
  return (
    <div className="space-y-1">
      <span className="text-xs text-muted-foreground">Color by</span>
      <Select
        value={distinctlyColor}
        onValueChange={(v) => {
          set("distinctlyColor", v as ColorTarget);
          bumpOverlay();
        }}
      >
        <SelectTrigger size="sm" className="h-7 text-xs w-full" aria-label="Color by">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {COLOR_TARGETS.map((c) => (
            <SelectItem key={c.value} value={c.value}>
              {c.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export function ViewPanel() {
  const currentColormap = useAppStore((s) => s.colormap);
  const rotation = useAppStore((s) => s.rotation);
  const set = useAppStore((s) => s.set);

  return (
    <div className="flex flex-col">
      <div className="border-b border-border px-2 py-1">
        <PrefsLink to={{ page: "display" }}>Display preferences…</PrefsLink>
      </div>

      {/* Intensity histogram and LUT */}
      <Section title="Intensity">
        <IntensityHistogram />
        <div className="space-y-1">
          <span className="text-xs text-muted-foreground">Colormap</span>
          <Select
            value={currentColormap}
            onValueChange={(v) => set("colormap", v)}
          >
            <SelectTrigger size="sm" className="h-7 text-xs w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.keys(COLORMAPS).map((name) => (
                <SelectItem key={name} value={name}>
                  <div className="flex items-center gap-2">
                    <ColormapSwatch name={name} />
                    <span>{name}</span>
                  </div>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </Section>

      {/* Rotation */}
      <Section title="Rotation" defaultOpen={false}>
        <div className="flex gap-1">
          {ROTATIONS.map((deg) => (
            <Button
              key={deg}
              variant={rotation === deg ? "default" : "subtle"}
              size="xs"
              className="text-[10px] h-6 flex-1"
              onClick={() => set("rotation", deg)}
            >
              {deg}°
            </Button>
          ))}
        </div>
      </Section>

      {/* Overlay visibility: quick toggles, like View ▸ Show … */}
      <Section title="Overlay">
        <Toggle label="Show instances" storeKey="showInstances" />
        <Toggle label="Show node names" storeKey="showLabels" />
        <Toggle label="Show edges" storeKey="showEdges" />
        <Toggle label="Show track scores" storeKey="showTrackScore" />
        <Toggle label="Show mean node score" storeKey="showMeanNodeScore" />
        <Toggle label="Show bounding boxes" storeKey="showBboxes" />
        <Toggle label="Show centroids" storeKey="showCentroids" />
        <Toggle label="Show boxes around poses" storeKey="showPoseBboxes" />
        <PoseBboxControls />
        <Toggle label="Show non-visible nodes" storeKey="showNonVisibleNodes" />
        <DisplayModeSelect />
        <ColorBySelect />
      </Section>

      {/* Style, color, trails and the magnifier are lasting preferences,
          changed in one place: the Preferences window. */}
      <Section title="More in Preferences">
        <PrefsLink to={{ id: "display.edgeStyle" }}>Style: lines, markers, labels…</PrefsLink>
        <PrefsLink to={{ id: "display.palette" }}>Color: palette, predictions…</PrefsLink>
        <PrefsLink to={{ id: "magnifier.trailLength" }}>Trails…</PrefsLink>
        <PrefsLink to={{ id: "magnifier.show" }}>Magnifier…</PrefsLink>
        <PrefsLink to={{ id: "magnifier.temporalLoupe" }}>Visualize neighboring frames…</PrefsLink>
      </Section>
    </div>
  );
}
