/**
 * sleap-nn's training preview for a local run folder (#659; sleap-nn 0.4.0a3+):
 * one training frame with the ground truth (green) and, once post-training
 * inference has run, the model's predictions (orange, with scores) drawn on
 * it. Shows nothing when the run has no preview (older sleap-nn, a remote run,
 * or `save_preview: false`).
 */
import { useEffect, useRef, useState } from "react";
import { getPlatform } from "@/platform/index";
import { PREVIEW_GT, PREVIEW_IMAGE, PREVIEW_PRED, parsePreviewDocument, type PreviewDocument } from "@/lib/trainingPreview";

const GT_COLOR = "#22c55e";
const PRED_COLOR = "#f97316";

function draw(ctx: CanvasRenderingContext2D, doc: PreviewDocument, color: string, withScores: boolean) {
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 2;
  ctx.font = "12px sans-serif";
  for (const inst of doc.instances) {
    if (inst.bbox) {
      const [x1, y1, x2, y2] = inst.bbox;
      ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
      const caption = [inst.label, withScores && inst.score != null ? inst.score.toFixed(2) : null].filter(Boolean).join(" ");
      if (caption) ctx.fillText(caption, x1 + 2, Math.max(12, y1 - 3));
    }
    for (const [a, b] of doc.edges) {
      const p = inst.points[a];
      const q = inst.points[b];
      if (!p || !q) continue;
      ctx.beginPath();
      ctx.moveTo(p[0], p[1]);
      ctx.lineTo(q[0], q[1]);
      ctx.stroke();
    }
    for (const p of inst.points) {
      if (!p) continue;
      ctx.beginPath();
      ctx.arc(p[0], p[1], 3, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

export function TrainingPreview({ runDir, refreshKey }: { runDir: string | null; refreshKey?: unknown }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<{ image: ImageBitmap; gt: PreviewDocument | null; pred: PreviewDocument | null } | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!runDir) {
      setState(null);
      return;
    }
    (async () => {
      try {
        const platform = await getPlatform();
        const join = (name: string) => `${runDir.replace(/[/\\]+$/, "")}/${name}`;
        const bytes = await platform.readFile(join(PREVIEW_IMAGE));
        const image = await createImageBitmap(new Blob([bytes as BlobPart], { type: "image/jpeg" }));
        const readDoc = async (name: string) => {
          try {
            return parsePreviewDocument(JSON.parse(new TextDecoder().decode(await platform.readFile(join(name)))));
          } catch {
            return null;
          }
        };
        const [gt, pred] = await Promise.all([readDoc(PREVIEW_GT), readDoc(PREVIEW_PRED)]);
        if (!cancelled) setState({ image, gt, pred });
      } catch {
        if (!cancelled) setState(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [runDir, refreshKey]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx || !state) return;
    canvas.width = state.image.width;
    canvas.height = state.image.height;
    ctx.drawImage(state.image, 0, 0);
    if (state.gt) draw(ctx, state.gt, GT_COLOR, false);
    if (state.pred) draw(ctx, state.pred, PRED_COLOR, true);
  }, [state]);

  if (!state) return null;
  return (
    <div data-testid="training-preview">
      <div className="text-xs font-semibold text-foreground mb-1">
        Training preview <span className="font-normal text-muted-foreground">(ground truth green{state.pred ? ", predictions orange" : "; predictions appear after training"})</span>
      </div>
      <canvas ref={canvasRef} className="w-full h-auto rounded border border-border/40" />
    </div>
  );
}
