/**
 * A look inside a `.slp` file without opening it: one frame with its poses,
 * a slider through the frames that can be shown, and what the file holds.
 * The same content as the Explorer / Finder preview of a `.slp`, read by the
 * same native reader (`lib/slpPreview.ts`). Desktop only.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Loader2 } from "lucide-react";
import {
  PREVIEW_PALETTE,
  frameExtent,
  slpPreview,
  slpPreviewFrame,
  type SlpFrame,
  type SlpPreview,
  type SlpPreviewSkeleton,
  type SlpPreviewSummary,
} from "@/lib/slpPreview";
import { cn } from "@/lib/utils";

/** Draw `frame` (its picture, else a blank frame) and its poses onto `canvas`. */
async function drawFrame(canvas: HTMLCanvasElement, frame: SlpFrame, skeletons: SlpPreviewSkeleton[]) {
  const extent = frameExtent(frame);
  // Enough pixels for the pane at 2x, however large the video's frames are.
  const scale = Math.min(1, 900 / Math.max(extent.width, extent.height));
  canvas.width = Math.max(1, Math.round(extent.width * scale));
  canvas.height = Math.max(1, Math.round(extent.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.fillStyle = "#0b0b0c";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const img = frame.image;
  if (img?.kind === "encoded") {
    const el = new Image();
    el.src = `data:image/${img.data.startsWith("/9j/") ? "jpeg" : "png"};base64,${img.data}`;
    try {
      await el.decode();
      ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
    } catch {
      /* the poses still show */
    }
  } else if (img?.kind === "raw" && img.width > 0 && img.height > 0) {
    const bytes = Uint8Array.from(atob(img.data), (c) => c.charCodeAt(0));
    const rgba = new Uint8ClampedArray(img.width * img.height * 4);
    const ch = img.channels;
    for (let i = 0, n = img.width * img.height; i < n; i++) {
      const s = i * ch;
      const d = i * 4;
      const a = bytes[s];
      const b = ch >= 3 ? bytes[s + 1] : a;
      const c = ch >= 3 ? bytes[s + 2] : a;
      rgba[d] = ch >= 3 && img.isBgr ? c : a;
      rgba[d + 1] = b;
      rgba[d + 2] = ch >= 3 && img.isBgr ? a : c;
      rgba[d + 3] = 255;
    }
    const full = document.createElement("canvas");
    full.width = img.width;
    full.height = img.height;
    full.getContext("2d")?.putImageData(new ImageData(rgba, img.width, img.height), 0, 0);
    ctx.drawImage(full, 0, 0, canvas.width, canvas.height);
  }

  const line = Math.max(1.5, Math.min(canvas.width, canvas.height) / 220);
  const dot = line * 1.6;
  (frame.poses?.instances ?? []).forEach((inst, i) => {
    const color = PREVIEW_PALETTE[(inst.track_idx ?? i) % PREVIEW_PALETTE.length];
    const at = (k: number) => {
      const p = inst.points[k];
      return p && p.visible && Number.isFinite(p.x) && Number.isFinite(p.y)
        ? { x: (p.x - extent.x) * scale, y: (p.y - extent.y) * scale }
        : null;
    };
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = line;
    ctx.lineCap = "round";
    // A prediction is drawn lighter than a label made by hand.
    ctx.globalAlpha = inst.is_predicted ? 0.7 : 1;
    for (const [a, b] of skeletons[inst.skeleton_idx]?.edges ?? []) {
      const pa = at(a);
      const pb = at(b);
      if (!pa || !pb) continue;
      ctx.beginPath();
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
      ctx.stroke();
    }
    inst.points.forEach((_, k) => {
      const p = at(k);
      if (!p) return;
      ctx.beginPath();
      ctx.arc(p.x, p.y, dot, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.globalAlpha = 1;
  });
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</dt>
      <dd className="truncate font-medium text-foreground" title={value}>
        {value}
      </dd>
    </div>
  );
}

/**
 * The preview of the `.slp` file at `path` (a native path). `header` goes
 * between the frame and the facts (the file's name, where an owner has one to
 * show); `onSummary` is told what the file holds once it is read.
 */
export function SlpPreviewView({
  path,
  className,
  header,
  onSummary,
}: {
  path: string;
  className?: string;
  header?: ReactNode;
  onSummary?: (summary: SlpPreviewSummary) => void;
}) {
  const [preview, setPreview] = useState<SlpPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [index, setIndex] = useState<number | null>(null);
  const [frame, setFrame] = useState<SlpFrame | null>(null);
  const [loadingFrame, setLoadingFrame] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const onSummaryRef = useRef(onSummary);
  onSummaryRef.current = onSummary;

  useEffect(() => {
    let alive = true;
    setPreview(null);
    setError(null);
    setIndex(null);
    setFrame(null);
    slpPreview(path).then(
      (p) => {
        if (!alive) return;
        setPreview(p);
        setIndex(p.bestFrame);
        onSummaryRef.current?.(p.summary);
      },
      (err) => alive && setError(typeof err === "string" ? err : err instanceof Error ? err.message : String(err)),
    );
    return () => {
      alive = false;
    };
  }, [path]);

  useEffect(() => {
    if (index === null) return;
    let alive = true;
    setLoadingFrame(true);
    slpPreviewFrame(path, index).then(
      (f) => {
        if (!alive) return;
        setFrame(f);
        setLoadingFrame(false);
      },
      () => alive && setLoadingFrame(false),
    );
    return () => {
      alive = false;
    };
  }, [path, index]);

  const skeletons = preview?.summary.skeletons;
  useEffect(() => {
    if (frame && canvasRef.current && skeletons) void drawFrame(canvasRef.current, frame, skeletons);
  }, [frame, skeletons]);

  const summary = preview?.summary;
  const frames = summary?.preview_frames ?? [];
  const entry = index !== null ? frames[index] : undefined;
  const bins = useMemo(() => summary?.timeline_bins ?? [], [summary]);
  const maxBin = useMemo(() => Math.max(1, ...bins), [bins]);

  if (error) {
    return (
      <div className={cn("space-y-3", className)}>
        <p className="rounded-md border border-border bg-muted/30 p-3 text-muted-foreground">
          This file can&apos;t be previewed: {error}
        </p>
        {header}
      </div>
    );
  }
  if (!summary) {
    return (
      <div className={cn("space-y-3", className)}>
        <div className="flex h-32 items-center justify-center gap-2 rounded-md border border-border bg-black/40 text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Reading the file…
        </div>
        {header}
      </div>
    );
  }

  const c = summary.counts;
  const skeleton = summary.skeletons[0];
  const hasPicture = !!frame?.image;
  return (
    <div className={cn("space-y-3", className)} data-testid="slp-preview">
      {frames.length > 0 ? (
        <div className="space-y-1.5">
          <div className="relative overflow-hidden rounded-md border border-border bg-black">
            <canvas ref={canvasRef} className="block max-h-56 w-full object-contain" aria-label="Preview of a labeled frame" />
            {loadingFrame && (
              <Loader2 className="absolute right-1.5 top-1.5 h-3.5 w-3.5 animate-spin text-white/70" />
            )}
            {frame && !hasPicture && (
              <span className="absolute bottom-1 left-1.5 rounded-sm bg-black/60 px-1.5 py-px text-[10px] text-white/70">
                Poses only: the video is in another file
              </span>
            )}
          </div>
          {frames.length > 1 && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label="Previous frame"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                disabled={index === null || index <= 0}
                onClick={() => setIndex((i) => (i === null ? i : Math.max(0, i - 1)))}
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <input
                type="range"
                aria-label="Frame to preview"
                min={0}
                max={frames.length - 1}
                value={index ?? 0}
                onChange={(e) => setIndex(Number(e.target.value))}
                className="h-1 min-w-0 flex-1 cursor-pointer accent-primary"
              />
              <button
                type="button"
                aria-label="Next frame"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                disabled={index === null || index >= frames.length - 1}
                onClick={() => setIndex((i) => (i === null ? i : Math.min(frames.length - 1, i + 1)))}
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          {entry && (
            <p className="text-muted-foreground">
              Frame {entry.frame_idx.toLocaleString()}
              {summary.videos.length > 1 && ` of video ${entry.video_idx + 1}`}
              {" · "}
              {entry.instance_count} instance{entry.instance_count === 1 ? "" : "s"}
            </p>
          )}
        </div>
      ) : (
        <p className="rounded-md border border-border bg-muted/30 p-3 text-muted-foreground">No labeled frames in this file.</p>
      )}

      {header}

      <dl className="grid grid-cols-3 gap-x-3 gap-y-2">
        <Fact label="Labeled" value={`${c.labeled_frames.toLocaleString()} frame${c.labeled_frames === 1 ? "" : "s"}`} />
        <Fact label="Instances" value={c.instances.toLocaleString()} />
        <Fact label="Videos" value={c.videos.toLocaleString()} />
        {c.user_instances > 0 && c.predicted_instances > 0 && (
          <>
            <Fact label="By hand" value={c.user_instances.toLocaleString()} />
            <Fact label="Predicted" value={c.predicted_instances.toLocaleString()} />
          </>
        )}
        {c.tracks > 0 && <Fact label="Tracks" value={c.tracks.toLocaleString()} />}
      </dl>

      {bins.some((b) => b > 0) && (
        <div>
          <p className="pb-1 text-[10px] uppercase tracking-wider text-muted-foreground">Where the labels are</p>
          <div className="flex h-5 items-end gap-px" aria-hidden>
            {bins.map((b, i) => (
              <span
                key={i}
                className="min-w-0 flex-1 rounded-[1px] bg-primary/70"
                style={{ height: `${b > 0 ? Math.max(12, (b / maxBin) * 100) : 0}%` }}
              />
            ))}
          </div>
        </div>
      )}

      {skeleton && (
        <div>
          <p className="pb-1 text-[10px] uppercase tracking-wider text-muted-foreground">
            Skeleton{summary.skeletons.length > 1 ? `s (${summary.skeletons.length})` : ""}
          </p>
          <p className="text-foreground">
            {skeleton.name || "Unnamed"} · {skeleton.nodes.length} node{skeleton.nodes.length === 1 ? "" : "s"}
          </p>
          <p className="line-clamp-2 text-muted-foreground" title={skeleton.nodes.join(", ")}>
            {skeleton.nodes.join(", ")}
          </p>
        </div>
      )}

      {summary.videos.length > 0 && (
        <details className="group">
          <summary className="cursor-pointer list-none text-[10px] uppercase tracking-wider text-muted-foreground hover:text-foreground">
            <ChevronRight className="mr-0.5 inline h-3 w-3 transition-transform group-open:rotate-90" />
            Videos ({summary.videos.length})
          </summary>
          <ul className="space-y-1 pt-1.5">
            {summary.videos.slice(0, 40).map((v) => (
              <li key={v.index} className="min-w-0">
                <p className="truncate text-foreground" title={v.filename}>
                  {v.display_name || v.filename}
                </p>
                <p className="text-muted-foreground">
                  {[
                    v.frame_count ? `${v.frame_count.toLocaleString()} frames` : null,
                    v.width && v.height ? `${v.width} × ${v.height}` : null,
                    v.embedded ? "frames stored in the file" : null,
                  ]
                    .filter(Boolean)
                    .join(" · ") || "No details stored"}
                </p>
              </li>
            ))}
            {summary.videos.length > 40 && <li className="text-muted-foreground">and {summary.videos.length - 40} more</li>}
          </ul>
        </details>
      )}
    </div>
  );
}
