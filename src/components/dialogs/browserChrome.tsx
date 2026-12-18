/**
 * The file browser window's frame: handles to resize it from any edge or
 * corner, and the dividers between its panes (`RemoteFileBrowser`).
 */
import { useRef } from "react";
import { cn } from "@/lib/utils";

export interface WindowSize {
  width: number;
  height: number;
}

/** The size a drag has reached, within `min` and the room the app's window leaves. */
export function clampWindowSize(size: WindowSize, min: WindowSize, viewport: WindowSize): WindowSize {
  const maxW = Math.max(min.width, Math.floor(viewport.width * 0.96));
  const maxH = Math.max(min.height, Math.floor(viewport.height * 0.92));
  return {
    width: Math.round(Math.min(maxW, Math.max(min.width, size.width))),
    height: Math.round(Math.min(maxH, Math.max(min.height, size.height))),
  };
}

type Edge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

const EDGES: { edge: Edge; className: string; label: string }[] = [
  { edge: "n", className: "left-3 right-3 top-0 h-1.5 cursor-ns-resize", label: "top edge" },
  { edge: "s", className: "left-3 right-3 bottom-0 h-1.5 cursor-ns-resize", label: "bottom edge" },
  { edge: "w", className: "top-3 bottom-3 left-0 w-1.5 cursor-ew-resize", label: "left edge" },
  { edge: "e", className: "top-3 bottom-3 right-0 w-1.5 cursor-ew-resize", label: "right edge" },
  { edge: "nw", className: "left-0 top-0 h-3 w-3 cursor-nwse-resize", label: "top left corner" },
  { edge: "ne", className: "right-0 top-0 h-3 w-3 cursor-nesw-resize", label: "top right corner" },
  { edge: "sw", className: "left-0 bottom-0 h-3 w-3 cursor-nesw-resize", label: "bottom left corner" },
  { edge: "se", className: "right-0 bottom-0 h-3 w-3 cursor-nwse-resize", label: "bottom right corner" },
];

/**
 * Handles along a centered window's edges and corners. The window stays
 * centered, so it grows on both sides at once: an edge moves with the pointer
 * by changing the size at twice the pointer's travel.
 *
 * `onResize` is called while dragging, `onDone` once with the final size.
 */
export function ResizeHandles({
  size,
  min,
  onResize,
  onDone,
}: {
  size: WindowSize;
  min: WindowSize;
  onResize: (size: WindowSize) => void;
  onDone: (size: WindowSize) => void;
}) {
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const start = (edge: Edge) => (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const from = { x: e.clientX, y: e.clientY, ...sizeRef.current };
    const sx = edge.includes("e") ? 1 : edge.includes("w") ? -1 : 0;
    const sy = edge.includes("s") ? 1 : edge.includes("n") ? -1 : 0;
    let last: WindowSize = sizeRef.current;
    const at = (ev: PointerEvent) =>
      clampWindowSize(
        {
          width: from.width + 2 * sx * (ev.clientX - from.x),
          height: from.height + 2 * sy * (ev.clientY - from.y),
        },
        min,
        { width: window.innerWidth, height: window.innerHeight },
      );
    const move = (ev: PointerEvent) => {
      last = at(ev);
      onResize(last);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      onDone(last);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  return (
    <>
      {EDGES.map(({ edge, className, label }) => (
        <div
          key={edge}
          role="separator"
          aria-label={`Resize from the ${label}`}
          data-resize-edge={edge}
          className={cn("absolute z-20 touch-none", className)}
          onPointerDown={start(edge)}
        />
      ))}
      {/* The one visible hint that the window resizes at all. */}
      <svg
        aria-hidden
        viewBox="0 0 10 10"
        className="pointer-events-none absolute bottom-0.5 right-0.5 z-10 h-2.5 w-2.5 text-muted-foreground/50"
      >
        <path d="M9 3 3 9M9 6.5 6.5 9" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" fill="none" />
      </svg>
    </>
  );
}

/**
 * The divider between two panes: a hairline to look at, a wider strip to
 * grab. `side` says which pane it resizes: dragging away from that pane makes
 * it wider. Arrow keys move it too.
 */
export function PaneSplitter({
  side,
  width,
  min,
  max,
  label,
  onResize,
  onDone,
}: {
  /** The pane this divider belongs to: the one on its `left` or `right`. */
  side: "left" | "right";
  width: number;
  min: number;
  max: number;
  label: string;
  onResize: (width: number) => void;
  onDone: (width: number) => void;
}) {
  const clamp = (w: number) => Math.round(Math.min(max, Math.max(min, w)));
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      className="group relative z-[3] w-px shrink-0 cursor-col-resize bg-border outline-none"
      onKeyDown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        e.stopPropagation();
        const dir = (e.key === "ArrowRight" ? 1 : -1) * (side === "left" ? 1 : -1);
        const next = clamp(width + dir * 16);
        onResize(next);
        onDone(next);
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const startX = e.clientX;
        let last = width;
        const move = (ev: PointerEvent) => {
          const dx = ev.clientX - startX;
          last = clamp(width + (side === "left" ? dx : -dx));
          onResize(last);
        };
        const up = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
          window.removeEventListener("pointercancel", up);
          onDone(last);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
        window.addEventListener("pointercancel", up);
      }}
    >
      <span className="absolute inset-y-0 -left-1 -right-1 group-hover:bg-primary/40 group-focus-visible:bg-primary/60" />
    </div>
  );
}
