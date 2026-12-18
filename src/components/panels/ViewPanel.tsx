/**
 * View panel: what changes while you look at a video — the intensity
 * window in the video's native units (histogram, Auto, gamma, invert) with
 * its colormap, rotation, and quick overlay toggles.
 *
 * Lasting display preferences (line and marker style, palette, trails, the
 * magnifier and neighboring frames) live in Preferences ▸ Display and
 * Magnifier & trails; the links here open the window at the right setting,
 * so each is changed in one place. The intensity window is per video and
 * never saved (a native range means nothing for the next video).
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
import { Slider } from "@/components/ui/slider";
import { NON_VISIBLE_SCOPE_CHOICES, countPlacedNonVisibleNodes, type NonVisibleNodesScope } from "@/lib/instanceVisibility";
import { ChevronRight, Settings } from "lucide-react";
import { cn } from "@/lib/utils";
import { useState, useRef, useEffect, useCallback } from "react";
import type { ColorTarget } from "../../types";
import type { PixelDtype } from "@talmolab/sleap-io.js";
import {
  autoContrastWindow,
  binStart,
  intensityAxis,
  intensityStep,
  isFloatDtype,
  roundToStep,
} from "@/lib/intensity";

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

/** Why "Show track scores" is greyed out: the score is a suffix of the track name. */
const TRACK_SCORE_NEEDS_NAMES = "Track scores follow track names: turn on Show track names to see them.";

/** Toggle row with label and checkbox. */
function Toggle({
  label,
  storeKey,
  disabled = false,
  title,
}: {
  label: string;
  disabled?: boolean;
  /** Tooltip, e.g. why the toggle is disabled. */
  title?: string;
  storeKey:
    | "showInstances"
    | "showLabels"
    | "showEdges"
    | "showTrackNames"
    | "showTrackScore"
    | "showMeanNodeScore"
    | "showBboxes"
    | "showCentroids"
    | "showPoseBboxes"
    | "poseBboxIncludePredicted"
    | "showNonVisibleNodes"
    | "showOnlySelectedInstance";
}) {
  const value = useAppStore((s) => s[storeKey]) as boolean;
  const toggle = useAppStore((s) => s.toggle);
  const bumpOverlay = useAppStore((s) => s.bumpOverlayVersion);

  return (
    <label
      title={title}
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

/**
 * Settings for Show non-visible nodes, shown while it's on: whose non-visible
 * nodes are drawn, and a note when this frame has none that could be drawn (a
 * node with no position never is), so the toggle never looks broken. Built from
 * NON_VISIBLE_SCOPE_CHOICES, as the View menu and Preferences are.
 */
function NonVisibleNodesControls() {
  const show = useAppStore((s) => s.showNonVisibleNodes);
  const scope = useAppStore((s) => s.nonVisibleNodesScope);
  const setScope = useAppStore((s) => s.setNonVisibleNodesScope);
  const placed = useAppStore((s) => countPlacedNonVisibleNodes(s.labeledFrame?.instances ?? []));
  if (!show) return null;

  return (
    <div className="ml-5 space-y-1 text-xs">
      <label className="flex items-center justify-between gap-2">
        <span className="text-muted-foreground">For</span>
        <Select value={scope} onValueChange={(v) => setScope(v as NonVisibleNodesScope)}>
          <SelectTrigger size="sm" className="h-6 text-xs min-w-0 flex-1" aria-label="Show non-visible nodes for">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {NON_VISIBLE_SCOPE_CHOICES.map(([label, value]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      {placed === 0 && (
        <p className="text-muted-foreground">
          None on this frame. Nodes with no position are never drawn.
        </p>
      )}
    </div>
  );
}

/** Note under Show only the selected instance, while it's on: how to pick. */
function OnlySelectedHint() {
  const on = useAppStore((s) => s.showOnlySelectedInstance);
  const selected = useAppStore((s) => s.instance !== null);
  if (!on) return null;
  return (
    <p className="ml-5 text-xs text-muted-foreground">
      {selected
        ? "Pick another in the Instances panel to switch."
        : "Showing the first instance. Click it, or pick one in the Instances panel."}
    </p>
  );
}

const HIST_WIDTH = 200;
const HIST_HEIGHT = 60;

/** Bit-depth label for a deep video, e.g. "16-bit (uint16)". */
function dtypeLabel(dtype: PixelDtype): string {
  const bits: Record<PixelDtype, string> = {
    uint8: "8-bit",
    int8: "8-bit signed",
    uint16: "16-bit",
    int16: "16-bit signed",
    uint32: "32-bit",
    int32: "32-bit signed",
    float32: "32-bit float",
    float64: "64-bit float",
  };
  return `${bits[dtype]} (${dtype})`;
}

/** A number input that commits on blur / Enter (so "0." can be typed). */
function IntensityInput({
  label,
  value,
  step,
  onCommit,
}: {
  label: string;
  value: number;
  step: number;
  onCommit: (v: number) => void;
}) {
  const shown = String(roundToStep(value, step));
  const [draft, setDraft] = useState(shown);
  useEffect(() => setDraft(shown), [shown]);
  const commit = () => {
    const n = Number(draft);
    if (draft.trim() !== "" && Number.isFinite(n)) onCommit(n);
    else setDraft(shown);
  };
  return (
    <div className="flex items-center gap-1 min-w-0">
      <span className="text-[10px] text-muted-foreground">{label}</span>
      <input
        type="number"
        step={step}
        value={draft}
        aria-label={`Intensity ${label.toLowerCase()}`}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
        className="w-16 h-6 text-xs tabular-nums bg-background border border-border rounded px-1 text-foreground"
      />
    </div>
  );
}

/**
 * Intensity window over the frame's histogram, in the video's native units
 * (0-255 for 8-bit video; counts for 16-bit; values for float), plus Auto
 * (percentile), Reset, gamma and invert. See lib/intensity.ts.
 */
function IntensityHistogram() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const histogram = useAppStore((s) => s.frameHistogram);
  const lutMin = useAppStore((s) => s.lutMin);
  const lutMax = useAppStore((s) => s.lutMax);
  const gamma = useAppStore((s) => s.lutGamma);
  const invert = useAppStore((s) => s.lutInvert);
  const dtype = useAppStore((s) => s.intensityDtype);
  const defaultWindow = useAppStore((s) => s.intensityDefault);
  const set = useAppStore((s) => s.set);

  // Tell the viewer a histogram is on screen: it computes one for frames
  // whose pixels it would otherwise have to read back only while one is.
  useEffect(() => {
    const st = useAppStore.getState();
    st.set("frameHistogramWatchers", st.frameHistogramWatchers + 1);
    return () => {
      const now = useAppStore.getState();
      now.set("frameHistogramWatchers", Math.max(0, now.frameHistogramWatchers - 1));
    };
  }, []);

  const [dragging, setDragging] = useState<"min" | "max" | null>(null);
  // The axis is frozen while dragging so the bars don't rescale under the cursor.
  const dragAxisRef = useRef<[number, number] | null>(null);
  const liveAxis = intensityAxis(histogram, defaultWindow, [lutMin, lutMax]);
  const axis = dragging && dragAxisRef.current ? dragAxisRef.current : liveAxis;
  const span = axis[1] - axis[0];
  const step = intensityStep(dtype, span);
  const isFloat = isFloatDtype(dtype);
  // Smallest allowed gap between min and max.
  const gap = isFloat ? step : 1;

  const setWindow = useCallback(
    (lo: number, hi: number) => {
      set("lutMin", roundToStep(lo, step));
      set("lutMax", roundToStep(hi, step));
    },
    [set, step]
  );

  // Draw the histogram, the window, and the transfer curve (gamma / invert).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, HIST_WIDTH, HIST_HEIGHT);
    const toX = (v: number) => ((v - axis[0]) / span) * HIST_WIDTH;
    const minX = toX(lutMin);
    const maxX = toX(lutMax);

    if (!histogram) {
      ctx.fillStyle = "rgba(128, 128, 128, 0.3)";
      ctx.fillRect(0, 0, HIST_WIDTH, HIST_HEIGHT);
    } else {
      const bins = histogram.counts.length;
      // Normalize without the end bins, which often hold clipped outliers.
      let maxCount = 0;
      for (let i = 1; i < bins - 1; i++) maxCount = Math.max(maxCount, histogram.counts[i]!);
      if (maxCount === 0) maxCount = 1;

      ctx.fillStyle = "rgba(0, 0, 0, 0.4)";
      ctx.fillRect(0, 0, Math.max(0, minX), HIST_HEIGHT);
      ctx.fillRect(maxX, 0, HIST_WIDTH - maxX, HIST_HEIGHT);

      for (let i = 0; i < bins; i++) {
        const v0 = binStart(histogram, i);
        const v1 = binStart(histogram, i + 1);
        const x0 = toX(v0);
        const w = Math.max(toX(v1) - x0, 0.5);
        const h = Math.min((histogram.counts[i]! / maxCount) * HIST_HEIGHT, HIST_HEIGHT);
        const mid = (v0 + v1) / 2;
        ctx.fillStyle =
          mid >= lutMin && mid <= lutMax ? "rgba(180, 180, 255, 0.7)" : "rgba(100, 100, 100, 0.5)";
        ctx.fillRect(x0, HIST_HEIGHT - h, w + 0.5, h);
      }
    }

    // Transfer curve from min to max (shows gamma and invert).
    if (gamma !== 1 || invert) {
      ctx.strokeStyle = "rgba(255, 255, 255, 0.7)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      const steps = 32;
      for (let k = 0; k <= steps; k++) {
        const t = k / steps;
        let y = t ** gamma;
        if (invert) y = 1 - y;
        const x = minX + (maxX - minX) * t;
        const py = HIST_HEIGHT - y * HIST_HEIGHT;
        if (k === 0) ctx.moveTo(x, py);
        else ctx.lineTo(x, py);
      }
      ctx.stroke();
    }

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
  }, [histogram, lutMin, lutMax, gamma, invert, axis, span]);

  const valueFromX = useCallback(
    (clientX: number, ax: [number, number]) => {
      const canvas = canvasRef.current;
      if (!canvas) return ax[0];
      const rect = canvas.getBoundingClientRect();
      const f = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return roundToStep(ax[0] + f * (ax[1] - ax[0]), step);
    },
    [step]
  );

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      dragAxisRef.current = liveAxis;
      const v = valueFromX(e.clientX, liveAxis);
      setDragging(Math.abs(v - lutMin) <= Math.abs(v - lutMax) ? "min" : "max");
    },
    [lutMin, lutMax, liveAxis, valueFromX]
  );

  useEffect(() => {
    if (!dragging) return;
    const ax = dragAxisRef.current ?? liveAxis;
    const handleMove = (e: MouseEvent) => {
      const v = valueFromX(e.clientX, ax);
      const st = useAppStore.getState();
      if (dragging === "min") set("lutMin", Math.min(v, roundToStep(st.lutMax - gap, step)));
      else set("lutMax", Math.max(v, roundToStep(st.lutMin + gap, step)));
    };
    const handleUp = () => {
      setDragging(null);
      dragAxisRef.current = null;
    };
    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleUp);
    return () => {
      window.removeEventListener("mousemove", handleMove);
      window.removeEventListener("mouseup", handleUp);
    };
    // liveAxis is captured at mousedown (dragAxisRef); not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragging, set, valueFromX, gap, step]);

  return (
    <div className="space-y-2">
      {dtype !== "uint8" && (
        <div className="text-[10px] text-muted-foreground" data-testid="intensity-dtype">
          {dtypeLabel(dtype)}
        </div>
      )}
      <canvas
        ref={canvasRef}
        width={HIST_WIDTH}
        height={HIST_HEIGHT}
        className="w-full rounded border border-border cursor-ew-resize"
        style={{ height: HIST_HEIGHT }}
        onMouseDown={handleMouseDown}
        data-testid="intensity-histogram"
      />
      <div className="flex justify-between text-[10px] tabular-nums text-muted-foreground -mt-1">
        <span>{roundToStep(axis[0], step)}</span>
        <span>{roundToStep(axis[1], step)}</span>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <IntensityInput
          label="Min"
          value={lutMin}
          step={step}
          onCommit={(v) => set("lutMin", roundToStep(Math.min(v, lutMax - gap), step))}
        />
        <IntensityInput
          label="Max"
          value={lutMax}
          step={step}
          onCommit={(v) => set("lutMax", roundToStep(Math.max(v, lutMin + gap), step))}
        />
      </div>
      <div className="flex items-center gap-1">
        <Button
          variant="subtle"
          size="xs"
          className="text-[10px] h-6"
          disabled={!histogram}
          title="Saturate 0.35% of the frame's pixels at each end"
          onClick={() => {
            if (!histogram) return;
            const [lo, hi] = autoContrastWindow(histogram);
            setWindow(lo, hi);
          }}
        >
          Auto
        </Button>
        <Button
          variant="subtle"
          size="xs"
          className="text-[10px] h-6"
          title="Back to the video's default window, gamma 1, not inverted"
          onClick={() => {
            // Exact, not rounded to the input step: the untouched window draws
            // the frame as decoded.
            set("lutMin", defaultWindow[0]);
            set("lutMax", defaultWindow[1]);
            set("lutGamma", 1);
            set("lutInvert", false);
          }}
        >
          Reset
        </Button>
        <label className="ml-auto flex items-center gap-1 text-[10px] text-foreground cursor-pointer">
          <input
            type="checkbox"
            checked={invert}
            onChange={(e) => set("lutInvert", e.target.checked)}
            className="accent-primary h-3 w-3"
            aria-label="Invert intensities"
          />
          Invert
        </label>
      </div>
      <div className="space-y-1">
        <div className="flex items-center justify-between">
          <span className="text-xs text-muted-foreground">Gamma</span>
          <span className="text-xs tabular-nums text-foreground">{gamma.toFixed(2)}</span>
        </div>
        <Slider
          aria-label="Gamma"
          min={0.1}
          max={4}
          step={0.05}
          value={[gamma]}
          onValueChange={([v]) => set("lutGamma", Math.round(v * 100) / 100)}
        />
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
  const showTrackNames = useAppStore((s) => s.showTrackNames);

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
        <Toggle label="Show track names" storeKey="showTrackNames" />
        <Toggle
          label="Show track scores"
          storeKey="showTrackScore"
          disabled={!showTrackNames}
          title={showTrackNames ? undefined : TRACK_SCORE_NEEDS_NAMES}
        />
        <Toggle label="Show mean node score" storeKey="showMeanNodeScore" />
        <Toggle label="Show bounding boxes" storeKey="showBboxes" />
        <Toggle label="Show centroids" storeKey="showCentroids" />
        <Toggle label="Show boxes around poses" storeKey="showPoseBboxes" />
        <PoseBboxControls />
        <Toggle label="Show non-visible nodes" storeKey="showNonVisibleNodes" />
        <NonVisibleNodesControls />
        <Toggle label="Show only the selected instance" storeKey="showOnlySelectedInstance" />
        <OnlySelectedHint />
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
