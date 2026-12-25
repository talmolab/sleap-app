/**
 * Export-clip preview: a scrubbable, WYSIWYG view of one (focused) video.
 *
 * Each frame is composited at the clip's output resolution with the SAME
 * functions the encoder uses (buildExportRenderedInstances + renderInstances),
 * so it shows exactly what will be burned into the clip. "Encoded" goes one
 * step further: once you stop on a frame it is run through the real encoder
 * with the current settings (with the frames leading up to it) and decoded
 * back, so compression artifacts show before you export.
 *
 * The view fills the preview pane (it grows with the dialog and the pane
 * splitter), zooms with the wheel about the cursor and pans by dragging;
 * double-click fits it again. Below it: frame navigation, the scrubbar with
 * in/out handles, and the overlay/encoded toggles. Decode is coalesced to a
 * single in-flight read so scrubbing stays responsive on slow backends.
 */
import { instancesToShow } from "@/lib/usedPredictions";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronFirst,
  ChevronLast,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Loader2,
} from "lucide-react";
import { useAppStore } from "../../stores/appStore";
import type { LabeledFrame, Video } from "../../types";
import {
  buildExportRenderedInstances,
  computeClipOutputDimensions,
  clampClipScale,
  pixelToFrame,
  clampHandleDrag,
  clipOverlayRenderOptions,
  clipTrailStyle,
  CLIP_COLOR_PREDICTED,
  type ClipOverlayStyle,
} from "@/lib/videoExport";
import {
  FIT_VIEW,
  adjacentFrame,
  clampPan,
  viewPlacement,
  zoomAbout,
  type PreviewView,
} from "@/lib/clipPreviewView";
import { renderInstances } from "@/canvas/SkeletonRenderer";
import { renderTrails } from "@/canvas/TrailRenderer";
import { clipBoxesForFrame, renderClipBoxes } from "@/lib/clipBoxes";
import { hasAssignedTracks } from "@/lib/colorPalettes";
import { getActiveTrackOverrides } from "@/lib/trackColorOverrides";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

/** Result of rendering a frame through the encoder for the "Encoded" view. */
export type EncodedPreviewResult = ImageBitmap | "not-in-clip" | null;

interface ClipPreviewProps {
  video: Video;
  /** 0-based inclusive range for THIS video. */
  start: number;
  end: number;
  /** The clip's scale factor: the preview is composited at the clip's size. */
  scale: number;
  /** The dialog's overlay style, drawn exactly as the encoder will. */
  overlay: ClipOverlayStyle;
  /** Fired when the user drags an in/out handle or sets one at the seek head. */
  onRangeChange: (start: number, end: number) => void;
  /**
   * Encode the frames leading up to `frameIdx` with the current settings and
   * decode `frameIdx` back. Omitted → no "Encoded" view.
   */
  renderEncoded?: (
    frameIdx: number,
    opts: { signal: AbortSignal; overlay: boolean }
  ) => Promise<EncodedPreviewResult>;
  /** Changes whenever anything that affects the encoded frame changes. */
  encodeKey?: string;
}

/** Pause after the last seek before the encoded frame is rendered. */
const ENCODE_DEBOUNCE_MS = 200;
const WHEEL_ZOOM_STEP = 1.0015;

export function ClipPreview({
  video,
  start,
  end,
  scale,
  overlay,
  onRangeChange,
  renderEncoded,
  encodeKey = "",
}: ClipPreviewProps) {
  const labels = useAppStore((s) => s.labels);
  // View settings that shape the overlay (captured for WYSIWYG parity).
  const trackColorOverrides = useAppStore((s) =>
    getActiveTrackOverrides(s.trackColorOverrides, s.projectPath, s.filename),
  );
  const showNonVisibleNodes = useAppStore((s) => s.showNonVisibleNodes);
  const showInstances = useAppStore((s) => s.showInstances);
  const showBboxes = useAppStore((s) => s.showBboxes);
  const edgeStyle = useAppStore((s) => s.edgeStyle);

  const len = video.shape?.[0] ?? 0;
  const srcH = video.shape?.[1] ?? 0;
  const srcW = video.shape?.[2] ?? 0;
  const clipScale = clampClipScale(scale);
  const out = useMemo(
    () => computeClipOutputDimensions(srcW, srcH, clipScale),
    [srcW, srcH, clipScale]
  );

  const [seekFrame, setSeekFrame] = useState(start);
  const [frameText, setFrameText] = useState(String(start));
  const [showOverlay, setShowOverlay] = useState(true);
  const [showEncoded, setShowEncoded] = useState(false);
  const [encodeState, setEncodeState] = useState<"idle" | "busy" | "not-in-clip" | "error">(
    "idle"
  );
  const [view, setView] = useState<PreviewView>(FIT_VIEW);
  const [box, setBox] = useState({ w: 0, h: 0 });

  const boxRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  /** The raw composite at output resolution. */
  const rawRef = useRef<OffscreenCanvas | null>(null);
  /** The encoded frame, when shown, and which frame/settings it is for. */
  const encodedRef = useRef<{ bitmap: ImageBitmap; key: string } | null>(null);
  const decodingRef = useRef(false);
  const pendingRef = useRef<number | null>(null);
  const dragRef = useRef<"start" | "end" | "seek" | null>(null);
  const panRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);

  // Labeled frames for this video, indexed by frame for O(1) overlay lookup.
  const frameToLf = useMemo(() => {
    const m = new Map<number, LabeledFrame>();
    if (labels) for (const lf of labels.find({ video })) m.set(lf.frameIdx, lf);
    return m;
  }, [labels, video]);
  const labeledSorted = useMemo(
    () => [...frameToLf.keys()].sort((a, b) => a - b),
    [frameToLf]
  );

  const projectHasTracks = useMemo(() => hasAssignedTracks(labels), [labels]);

  const encodedKeyFor = useCallback(
    (frame: number) => `${frame}|${encodeKey}|${showOverlay}`,
    [encodeKey, showOverlay]
  );

  // ---- Paint: whichever image is current, placed by the view, at device px.
  const paint = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || box.w === 0 || box.h === 0) return;
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.max(1, Math.round(box.w * dpr));
    const ch = Math.max(1, Math.round(box.h * dpr));
    if (canvas.width !== cw) canvas.width = cw;
    if (canvas.height !== ch) canvas.height = ch;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    const enc = encodedRef.current;
    const image: CanvasImageSource | null =
      showEncoded && enc && enc.key === encodedKeyFor(seekFrame) ? enc.bitmap : rawRef.current;
    if (!image) return;
    const p = viewPlacement(view, box.w, box.h, out.width, out.height);
    // Past ~2 screen px per clip px, show pixels as pixels (artifacts too).
    ctx.imageSmoothingEnabled = p.scale * dpr < 2;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.drawImage(image, p.x, p.y, out.width * p.scale, out.height * p.scale);
  }, [box, view, out, showEncoded, seekFrame, encodedKeyFor]);

  const paintRef = useRef(paint);
  useEffect(() => {
    paintRef.current = paint;
    paint();
  }, [paint]);

  // ---- Composite the raw frame (decode + overlay) at output resolution.
  const drawFrame = useCallback(
    async (frameIdx: number) => {
      if (srcW === 0 || srcH === 0) return;
      // Coalesce: never issue a second decode while one is in flight — remember
      // the latest requested frame and draw it once the current read resolves.
      if (decodingRef.current) {
        pendingRef.current = frameIdx;
        return;
      }
      decodingRef.current = true;
      try {
        const { decodeExportFrame } = await import("@/lib/videoExportPipeline");
        // Unpinned: an interactive preview, only the newest frame matters.
        const frame = await decodeExportFrame(video, frameIdx, { pinned: false });
        let raw = rawRef.current;
        if (!raw || raw.width !== out.width || raw.height !== out.height) {
          raw = new OffscreenCanvas(out.width, out.height);
          rawRef.current = raw;
        }
        const ctx = raw.getContext("2d");
        if (!ctx) return;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, out.width, out.height);
        if (frame) ctx.drawImage(frame, 0, 0, srcW, srcH, 0, 0, out.width, out.height);
        if (showOverlay && labels) {
          const lf = frameToLf.get(frameIdx);
          const instances = buildExportRenderedInstances(lf ? instancesToShow(lf) : [], {
            palette: overlay.palette,
            distinctlyColor: overlay.colorBy,
            colorPredicted: CLIP_COLOR_PREDICTED,
            showNonVisibleNodes,
            tracks: labels.tracks ?? [],
            video,
            projectHasTracks,
            trackColorOverrides,
          });
          // Overlay in source space scaled to the clip, like the encoder.
          const s = out.width / srcW;
          ctx.setTransform(s, 0, 0, s, 0, 0);
          const trails = clipTrailStyle(overlay);
          const c2d = ctx as unknown as CanvasRenderingContext2D;
          if (trails.length > 0) {
            renderTrails(c2d, labels, frameIdx, video, trails.length, labels.tracks ?? [], overlay.palette, 1, trackColorOverrides, trails.style);
          }
          // Boxes in their category colors, behind the poses (as the encoder).
          if (showInstances && showBboxes) {
            renderClipBoxes(
              c2d,
              clipBoxesForFrame(labels, lf, video, {
                palette: overlay.palette,
                colorBy: overlay.colorBy,
                colorPredicted: CLIP_COLOR_PREDICTED,
                projectHasTracks,
                trackColorOverrides,
              }),
              overlay.poseOpacity,
            );
          }
          renderInstances(c2d, instances, {
            edgeStyle,
            showInstances,
            showNonVisibleNodes,
            ...clipOverlayRenderOptions(overlay),
            // Source-pixel sizes, scaled with the frame: the overlay's size
            // relative to the animals is what the clip shows at any scale.
            zoom: 1,
          });
          ctx.setTransform(1, 0, 0, 1, 0, 0);
        }
        paintRef.current();
      } finally {
        decodingRef.current = false;
        const next = pendingRef.current;
        pendingRef.current = null;
        // Through the ref: a request queued while this draw ran may be for the
        // same frame with new overlay settings, which this closure doesn't have.
        if (next !== null) void drawFrameRef.current(next);
      }
    },
    [
      video, srcW, srcH, out, showOverlay, labels, frameToLf,
      showNonVisibleNodes, showInstances, showBboxes, overlay, edgeStyle, projectHasTracks,
      trackColorOverrides,
    ]
  );

  const drawFrameRef = useRef(drawFrame);
  useEffect(() => {
    drawFrameRef.current = drawFrame;
    void drawFrame(seekFrame);
  }, [seekFrame, drawFrame]);

  // ---- Encoded view: render the frame through the encoder once seeking stops.
  useEffect(() => {
    if (!showEncoded || !renderEncoded) {
      setEncodeState("idle");
      return;
    }
    const key = encodedKeyFor(seekFrame);
    if (encodedRef.current?.key === key) {
      setEncodeState("idle");
      return;
    }
    const controller = new AbortController();
    setEncodeState("busy");
    const timer = window.setTimeout(async () => {
      try {
        const res = await renderEncoded(seekFrame, {
          signal: controller.signal,
          overlay: showOverlay,
        });
        if (controller.signal.aborted) {
          if (res instanceof ImageBitmap) res.close();
          return;
        }
        if (res instanceof ImageBitmap) {
          encodedRef.current?.bitmap.close();
          encodedRef.current = { bitmap: res, key };
          setEncodeState("idle");
          paintRef.current();
        } else {
          setEncodeState(res === "not-in-clip" ? "not-in-clip" : "error");
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          console.warn("[ClipPreview] encoded preview failed:", e);
          setEncodeState("error");
        }
      }
    }, ENCODE_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [showEncoded, renderEncoded, seekFrame, encodedKeyFor, showOverlay]);

  useEffect(
    () => () => {
      encodedRef.current?.bitmap.close();
      encodedRef.current = null;
    },
    []
  );

  // ---- Size: the canvas fills its pane.
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setBox({ w: Math.floor(width), h: Math.floor(height) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Keep the seek head in range if the video changes under us.
  useEffect(() => {
    if (len > 0 && seekFrame > len - 1) setSeekFrame(len - 1);
  }, [len, seekFrame]);
  useEffect(() => setFrameText(String(seekFrame)), [seekFrame]);

  const seek = useCallback(
    (f: number) => {
      if (len <= 0) return;
      setSeekFrame(Math.max(0, Math.min(len - 1, Math.round(f))));
    },
    [len]
  );

  // ---- Zoom / pan.
  const onWheel = useCallback(
    (e: WheelEvent) => {
      const el = boxRef.current;
      if (!el) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const factor = Math.pow(WHEEL_ZOOM_STEP, -e.deltaY);
      setView((v) =>
        zoomAbout(v, factor, e.clientX - r.left, e.clientY - r.top, box.w, box.h, out.width, out.height)
      );
    },
    [box, out]
  );
  useEffect(() => {
    // Non-passive, so the wheel zooms the preview instead of scrolling the dialog.
    const el = boxRef.current;
    if (!el) return;
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [onWheel]);

  const zoomBy = (factor: number) =>
    setView((v) => zoomAbout(v, factor, box.w / 2, box.h / 2, box.w, box.h, out.width, out.height));

  const applyPointer = useCallback(
    (clientX: number) => {
      const track = trackRef.current;
      if (!track) return;
      const rect = track.getBoundingClientRect();
      const frame = pixelToFrame(clientX - rect.left, rect.width, len);
      const mode = dragRef.current;
      if (mode === "start") {
        const ns = clampHandleDrag("start", frame, { start, end, len });
        onRangeChange(ns, end);
        setSeekFrame(ns);
      } else if (mode === "end") {
        const ne = clampHandleDrag("end", frame, { start, end, len });
        onRangeChange(start, ne);
        setSeekFrame(ne);
      } else {
        setSeekFrame(frame);
      }
    },
    [len, start, end, onRangeChange]
  );

  const capture = (e: React.PointerEvent) => {
    try {
      (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    } catch {
      // setPointerCapture throws if the pointer is no longer active; the drag
      // still works via event bubbling, so ignore.
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 10 : 1;
    let handled = true;
    if (e.key === "ArrowLeft") seek(seekFrame - step);
    else if (e.key === "ArrowRight") seek(seekFrame + step);
    else if (e.key === "Home") seek(start);
    else if (e.key === "End") seek(end);
    else if (e.key === "PageUp") {
      const f = adjacentFrame(labeledSorted, seekFrame, -1);
      if (f !== null) seek(f);
    } else if (e.key === "PageDown") {
      const f = adjacentFrame(labeledSorted, seekFrame, 1);
      if (f !== null) seek(f);
    } else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const pct = (f: number) =>
    len > 1 ? (Math.max(0, Math.min(len - 1, f)) / (len - 1)) * 100 : 0;

  if (srcW === 0 || srcH === 0) {
    return (
      <div className="text-xs text-muted-foreground py-6 text-center">
        Preview unavailable — video dimensions not loaded yet.
      </div>
    );
  }

  const prevLabeled = adjacentFrame(labeledSorted, seekFrame, -1);
  const nextLabeled = adjacentFrame(labeledSorted, seekFrame, 1);
  const zoomed = view.zoom > 1.0001;
  const navBtn = "h-7 w-7";

  return (
    <div
      className="flex h-full min-h-0 flex-col gap-2 outline-none"
      tabIndex={0}
      onKeyDown={onKeyDown}
      aria-label="Clip preview. Arrow keys step frames (Shift: 10), Home/End jump to the clip's start/end, Page Up/Down to labeled frames."
    >
      <div
        ref={boxRef}
        className={cn(
          "relative min-h-[120px] flex-1 overflow-hidden rounded bg-black/60 select-none touch-none",
          zoomed ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in"
        )}
        onPointerDown={(e) => {
          if (e.button !== 0 || !zoomed) return;
          capture(e);
          panRef.current = { x: e.clientX, y: e.clientY, panX: view.panX, panY: view.panY };
        }}
        onPointerMove={(e) => {
          const p = panRef.current;
          if (!p) return;
          setView((v) =>
            clampPan(
              { zoom: v.zoom, panX: p.panX + e.clientX - p.x, panY: p.panY + e.clientY - p.y },
              box.w, box.h, out.width, out.height
            )
          );
        }}
        onPointerUp={() => (panRef.current = null)}
        onPointerCancel={() => (panRef.current = null)}
        onDoubleClick={() => setView(FIT_VIEW)}
        title="Scroll to zoom, drag to pan, double-click to fit"
      >
        <canvas ref={canvasRef} className="absolute inset-0 h-full w-full" />
        <div className="pointer-events-none absolute left-2 top-2 flex gap-1.5 text-[11px]">
          {showEncoded && (
            <span className="rounded bg-black/70 px-1.5 py-0.5 text-white">
              {encodeState === "busy" ? (
                <span className="inline-flex items-center gap-1">
                  <Loader2 className="size-3 animate-spin" /> Encoding…
                </span>
              ) : encodeState === "not-in-clip" ? (
                "Not in the clip (no instances)"
              ) : encodeState === "error" ? (
                "Encoded preview failed"
              ) : (
                "Encoded"
              )}
            </span>
          )}
        </div>
        <div className="absolute right-2 top-2 flex items-center gap-1 text-[11px]">
          <span className="pointer-events-none rounded bg-black/70 px-1.5 py-0.5 tabular-nums text-white">
            {out.width}×{out.height}
            {zoomed ? ` · ${Math.round(view.zoom * 100)}%` : ""}
          </span>
          <Button size="sm" variant="secondary" className="h-6 px-1.5 text-[11px]" onClick={() => zoomBy(1.5)} aria-label="Zoom in">
            +
          </Button>
          <Button size="sm" variant="secondary" className="h-6 px-1.5 text-[11px]" onClick={() => zoomBy(1 / 1.5)} aria-label="Zoom out" disabled={!zoomed}>
            −
          </Button>
          <Button size="sm" variant="secondary" className="h-6 px-1.5 text-[11px]" onClick={() => setView(FIT_VIEW)} disabled={!zoomed}>
            Fit
          </Button>
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1">
        <Button variant="ghost" size="icon" className={navBtn} onClick={() => seek(start)} title="Clip start (Home)" aria-label="Go to clip start">
          <ChevronFirst className="size-4" />
        </Button>
        <Button variant="ghost" size="icon" className={navBtn} disabled={prevLabeled === null} onClick={() => prevLabeled !== null && seek(prevLabeled)} title="Previous labeled frame (Page Up)" aria-label="Previous labeled frame">
          <ChevronsLeft className="size-4" />
        </Button>
        <Button variant="ghost" size="icon" className={navBtn} onClick={() => seek(seekFrame - 1)} title="Previous frame (←, Shift: 10)" aria-label="Previous frame">
          <ChevronLeft className="size-4" />
        </Button>
        <Input
          aria-label="Preview frame"
          className="h-7 w-20 px-2 text-center text-xs tabular-nums"
          value={frameText}
          onChange={(e) => setFrameText(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") {
              const v = parseInt(frameText, 10);
              if (Number.isFinite(v)) seek(v);
              else setFrameText(String(seekFrame));
            }
          }}
          onBlur={() => {
            const v = parseInt(frameText, 10);
            if (Number.isFinite(v)) seek(v);
            else setFrameText(String(seekFrame));
          }}
        />
        <Button variant="ghost" size="icon" className={navBtn} onClick={() => seek(seekFrame + 1)} title="Next frame (→, Shift: 10)" aria-label="Next frame">
          <ChevronRight className="size-4" />
        </Button>
        <Button variant="ghost" size="icon" className={navBtn} disabled={nextLabeled === null} onClick={() => nextLabeled !== null && seek(nextLabeled)} title="Next labeled frame (Page Down)" aria-label="Next labeled frame">
          <ChevronsRight className="size-4" />
        </Button>
        <Button variant="ghost" size="icon" className={navBtn} onClick={() => seek(end)} title="Clip end (End)" aria-label="Go to clip end">
          <ChevronLast className="size-4" />
        </Button>
        <span className="ml-1 text-xs text-muted-foreground tabular-nums">
          / {(len - 1).toLocaleString()}
        </span>
        <div className="ml-auto flex gap-1">
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            onClick={() => onRangeChange(Math.min(seekFrame, end), end)}
            title="Start the clip at this frame"
          >
            Set start
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            onClick={() => onRangeChange(start, Math.max(seekFrame, start))}
            title="End the clip at this frame"
          >
            Set end
          </Button>
        </div>
      </div>

      <div
        ref={trackRef}
        className="relative h-6 shrink-0 bg-muted rounded cursor-pointer select-none touch-none"
        onPointerDown={(e) => {
          capture(e);
          dragRef.current = "seek";
          applyPointer(e.clientX);
        }}
        onPointerMove={(e) => {
          if (dragRef.current) applyPointer(e.clientX);
        }}
        onPointerUp={() => (dragRef.current = null)}
        onPointerCancel={() => (dragRef.current = null)}
      >
        {/* selected region */}
        <div
          className="absolute top-0 bottom-0 bg-primary/30 pointer-events-none"
          style={{ left: `${pct(start)}%`, width: `${Math.max(0, pct(end) - pct(start))}%` }}
        />
        {/* in / out handles */}
        <div
          role="slider"
          aria-label="Clip start"
          aria-valuemin={0}
          aria-valuemax={Math.max(0, len - 1)}
          aria-valuenow={start}
          className="absolute top-0 bottom-0 w-2 bg-primary rounded cursor-ew-resize"
          style={{ left: `${pct(start)}%`, transform: "translateX(-50%)" }}
          onPointerDown={(e) => {
            e.stopPropagation();
            capture(e);
            dragRef.current = "start";
            applyPointer(e.clientX);
          }}
        />
        <div
          role="slider"
          aria-label="Clip end"
          aria-valuemin={0}
          aria-valuemax={Math.max(0, len - 1)}
          aria-valuenow={end}
          className="absolute top-0 bottom-0 w-2 bg-primary rounded cursor-ew-resize"
          style={{ left: `${pct(end)}%`, transform: "translateX(-50%)" }}
          onPointerDown={(e) => {
            e.stopPropagation();
            capture(e);
            dragRef.current = "end";
            applyPointer(e.clientX);
          }}
        />
        {/* seek head */}
        <div
          className="absolute top-0 bottom-0 w-0.5 bg-foreground pointer-events-none"
          style={{ left: `${pct(seekFrame)}%`, transform: "translateX(-50%)" }}
        />
      </div>

      <div className="flex shrink-0 items-center justify-between gap-3 text-xs text-muted-foreground">
        <span className="tabular-nums">
          Clip {start.toLocaleString()}–{end.toLocaleString()} ({(end - start + 1).toLocaleString()} frames)
        </span>
        <div className="flex items-center gap-3">
          {renderEncoded && (
            <label
              className="flex items-center gap-1.5 cursor-pointer"
              title="Run each frame you stop on through the encoder with the current settings, to see compression artifacts before exporting"
            >
              <input
                type="checkbox"
                checked={showEncoded}
                onChange={(e) => setShowEncoded(e.target.checked)}
              />
              Show encoded
            </label>
          )}
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={showOverlay}
              onChange={(e) => setShowOverlay(e.target.checked)}
            />
            Show overlay
          </label>
        </div>
      </div>
    </div>
  );
}
