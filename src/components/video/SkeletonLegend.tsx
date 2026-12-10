/**
 * Skeleton legend for projects that use several skeletons (e.g. mice +
 * pellets): one row per skeleton with its marker shape in its colour, its
 * name and how many of its instances are on this frame. Clicking a row picks
 * that skeleton's colour and node shape (kept per project, not in the .slp).
 * A palette button turns skeleton colours on/off (shapes stay); ✕ hides the
 * legend (the status bar's skeleton marker brings it back).
 *
 * Where it sits is a hand-test choice (dev switch `?skeletonLegend=`):
 * `top-left` (default) or `top-right` on the video, or `status-bar` (drawn
 * by the status bar instead, see {@link SkeletonLegendInline}).
 *
 * Renders nothing on single-skeleton projects.
 */

import { Palette, RotateCcw, X } from "lucide-react";
import type { LabeledFrame, Skeleton } from "@talmolab/sleap-io.js";
import type { MarkerShape } from "@/canvas/SkeletonRenderer";
import { rgbToCSS, rgbToHex } from "@/lib/colorPalettes";
import {
  legendEntries,
  PICKABLE_SHAPES,
  SKELETON_COLORS,
  type SkeletonStyle,
  type SkeletonStyleOverride,
} from "@/lib/skeletonStyle";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useProjectKey } from "@/hooks/useSkeletonStyles";
import { skeletonDisplayName } from "@/lib/multiSkeleton";
import { devSwitch } from "@/lib/devSwitch";
import { useSkeletonOverlayStore } from "@/stores/skeletonOverlayStore";
import { useAppStore } from "@/stores/appStore";
import { cn } from "@/lib/utils";

export const LEGEND_PLACEMENTS = ["top-left", "top-right", "status-bar"] as const;
export type LegendPlacement = (typeof LEGEND_PLACEMENTS)[number];

export function legendPlacement(): LegendPlacement {
  return devSwitch("skeletonLegend", LEGEND_PLACEMENTS);
}

/** A node marker of `shape`, filled with `color`, as a 10 px icon. */
export function ShapeIcon({ shape, color }: { shape: MarkerShape; color: string }) {
  const common = { fill: color, stroke: color, strokeWidth: 1 };
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden className="shrink-0">
      {shape === "square" && <rect x="1.5" y="1.5" width="7" height="7" {...common} />}
      {shape === "diamond" && <polygon points="5,0.5 9.5,5 5,9.5 0.5,5" {...common} />}
      {shape === "triangle" && <polygon points="5,1 9.5,9 0.5,9" {...common} />}
      {shape === "cross" && <path d="M5 1v8M1 5h8" stroke={color} strokeWidth="2" fill="none" />}
      {(shape === "circle" || !shape) && <circle cx="5" cy="5" r="4" {...common} />}
    </svg>
  );
}

/** Instances of each skeleton on the frame (identical copies count together). */
function frameCounts(
  frame: LabeledFrame | null,
  styles: Map<Skeleton, SkeletonStyle>,
): Map<SkeletonStyle, number> {
  const out = new Map<SkeletonStyle, number>();
  for (const inst of frame?.instances ?? []) {
    const st = styles.get(inst.skeleton);
    if (st) out.set(st, (out.get(st) ?? 0) + 1);
  }
  return out;
}

const SHAPE_NAMES: Record<MarkerShape, string> = {
  circle: "Circle",
  square: "Square",
  diamond: "Diamond",
  triangle: "Triangle",
  cross: "Cross",
};

/** Pick one skeleton's colour and node shape (opened from its legend row). */
function SkeletonStylePicker({ style, name }: { style: SkeletonStyle; name: string }) {
  const projectKey = useProjectKey();
  const colorBySkeleton = useSkeletonOverlayStore((s) => s.colorBySkeleton);
  const skeletonName = style.skeleton.name ?? "";
  const pick = useSkeletonOverlayStore((s) => s.styleOverrides[projectKey]?.[skeletonName]);
  const setPick = (patch: SkeletonStyleOverride | null) =>
    useSkeletonOverlayStore.getState().setStyleOverride(projectKey, skeletonName, patch);
  const current = style.color ? rgbToHex(style.color).toLowerCase() : "instance";
  const swatch = "size-6 rounded-full border-2 outline-none focus-visible:ring-2 focus-visible:ring-ring";
  return (
    <div className="space-y-3 text-sm" data-testid="skeleton-style-picker">
      <div className="font-medium">{name}</div>
      <div className="space-y-1.5">
        <div className="text-xs text-muted-foreground">Colour</div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            className={cn("h-6 rounded-full border px-2 text-xs", current === "instance" ? "border-foreground" : "border-border")}
            aria-pressed={current === "instance"}
            onClick={() => setPick({ color: "instance" })}
          >
            Instance colours
          </button>
          {SKELETON_COLORS.map((c) => {
            const hex = rgbToHex(c).toLowerCase();
            return (
              <button
                key={hex}
                type="button"
                className={cn(swatch, current === hex ? "border-foreground" : "border-transparent")}
                style={{ background: rgbToCSS(c) }}
                aria-label={`Colour ${hex}`}
                aria-pressed={current === hex}
                onClick={() => setPick({ color: hex })}
              />
            );
          })}
          <label className="relative size-6 cursor-pointer" title="Any colour">
            <input
              type="color"
              className="absolute inset-0 size-6 cursor-pointer rounded-full border-0 p-0 opacity-0"
              value={current === "instance" ? "#ffffff" : current}
              onChange={(e) => setPick({ color: e.target.value })}
              aria-label="Any colour"
            />
            <span className="block size-6 rounded-full border border-border bg-[conic-gradient(red,yellow,lime,cyan,blue,magenta,red)]" />
          </label>
        </div>
        {!colorBySkeleton && (
          <p className="text-xs text-muted-foreground">Skeleton colours are off (palette button), so instances keep their usual colours.</p>
        )}
      </div>
      <div className="space-y-1.5">
        <div className="text-xs text-muted-foreground">Node shape</div>
        <div className="flex gap-1.5">
          {PICKABLE_SHAPES.map((sh) => (
            <button
              key={sh}
              type="button"
              className={cn(
                "flex size-8 items-center justify-center rounded-md border",
                style.shape === sh ? "border-foreground bg-accent" : "border-border hover:bg-accent/50",
              )}
              aria-label={SHAPE_NAMES[sh]}
              title={SHAPE_NAMES[sh]}
              aria-pressed={style.shape === sh}
              onClick={() => setPick({ shape: sh })}
            >
              <ShapeIcon shape={sh} color={rgbToCSS(style.swatch)} />
            </button>
          ))}
        </div>
      </div>
      {pick && (
        <button
          type="button"
          className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => setPick(null)}
        >
          <RotateCcw className="size-3" /> Reset to automatic
        </button>
      )}
    </div>
  );
}

function LegendRows({
  entries,
  counts,
  skeletons,
  inline = false,
  editable = false,
}: {
  entries: SkeletonStyle[];
  counts: Map<SkeletonStyle, number>;
  skeletons: readonly Skeleton[];
  inline?: boolean;
  /** Each row opens its colour / shape picker. */
  editable?: boolean;
}) {
  return (
    <>
      {entries.map((e) => {
        const name = skeletonDisplayName(e.skeleton, skeletons);
        const row = (
          <>
            <ShapeIcon shape={e.shape} color={rgbToCSS(e.swatch)} />
            <span>{name}</span>
            <span className="opacity-60 tabular-nums">{counts.get(e) ?? 0}</span>
          </>
        );
        const cls = cn("flex items-center gap-1.5 whitespace-nowrap", inline ? "" : "leading-5");
        if (!editable) {
          return (
            <span key={skeletons.indexOf(e.skeleton)} className={cls} data-testid="skeleton-legend-row">
              {row}
            </span>
          );
        }
        return (
          <Popover key={skeletons.indexOf(e.skeleton)}>
            <PopoverTrigger asChild>
              <button
                type="button"
                className={cn(cls, "-mx-1 w-[calc(100%+0.5rem)] rounded px-1 text-left hover:bg-white/10")}
                data-testid="skeleton-legend-row"
                title={`Colour and shape of ${name}`}
              >
                {row}
              </button>
            </PopoverTrigger>
            <PopoverContent align="start" side="right" className="w-64">
              <SkeletonStylePicker style={e} name={name} />
            </PopoverContent>
          </Popover>
        );
      })}
    </>
  );
}

/** The on-video legend (top-left / top-right placements). */
export function SkeletonLegend({
  styles,
  frame,
}: {
  styles: Map<Skeleton, SkeletonStyle>;
  frame: LabeledFrame | null;
}) {
  const showLegend = useSkeletonOverlayStore((s) => s.showLegend);
  const colorBySkeleton = useSkeletonOverlayStore((s) => s.colorBySkeleton);
  const skeletons = useAppStore((s) => s.labels?.skeletons) ?? [];
  const placement = legendPlacement();
  if (styles.size === 0 || !showLegend || placement === "status-bar") return null;
  const entries = legendEntries(styles);
  const counts = frameCounts(frame, styles);
  return (
    <div
      className={cn(
        "absolute top-2 z-20 rounded-md bg-black/60 px-2 py-1 text-[11px] text-white/90 pointer-events-auto",
        placement === "top-right" ? "right-2" : "left-2",
      )}
      data-testid="skeleton-legend"
      data-placement={placement}
    >
      <div className="flex items-center gap-1 pb-0.5 text-white/60">
        <span className="flex-1 uppercase tracking-wide text-[9px]">Skeletons</span>
        <button
          type="button"
          className={cn("rounded p-0.5 hover:bg-white/10", colorBySkeleton ? "text-white" : "text-white/40")}
          aria-label={colorBySkeleton ? "Use instance colours" : "Colour by skeleton"}
          title={colorBySkeleton ? "Skeleton colours on (click for shapes only)" : "Skeleton colours off (click to colour by skeleton)"}
          aria-pressed={colorBySkeleton}
          onClick={() => useSkeletonOverlayStore.getState().set({ colorBySkeleton: !colorBySkeleton })}
        >
          <Palette className="size-3" />
        </button>
        <button
          type="button"
          className="rounded p-0.5 hover:bg-white/10"
          aria-label="Hide skeleton legend"
          title="Hide (the skeleton count in the status bar shows it again)"
          onClick={() => useSkeletonOverlayStore.getState().set({ showLegend: false })}
        >
          <X className="size-3" />
        </button>
      </div>
      <LegendRows entries={entries} counts={counts} skeletons={skeletons} editable />
    </div>
  );
}

/** The legend drawn inline in the status bar (`status-bar` placement). */
export function SkeletonLegendInline({
  styles,
  frame,
}: {
  styles: Map<Skeleton, SkeletonStyle>;
  frame: LabeledFrame | null;
}) {
  const skeletons = useAppStore((s) => s.labels?.skeletons) ?? [];
  if (styles.size === 0) return null;
  return (
    <span className="flex items-center gap-2.5" data-testid="skeleton-legend-inline">
      <LegendRows
        entries={legendEntries(styles)}
        counts={frameCounts(frame, styles)}
        skeletons={skeletons}
        inline
      />
    </span>
  );
}
