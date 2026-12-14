/**
 * An AI app's proposed new instances on the frame on screen, drawn as ghosts
 * in its colour (PROPOSAL_COLOR): dashed edges, a ring on each node it is sure
 * of, and a larger rose ring with a "?" on each node it is unsure of, so the
 * nodes that need a look stand out before accepting. Nothing here is a pose:
 * the ghost can't be selected or dragged.
 */
import { PROPOSAL_COLOR } from "./proposalGhost";

/** Unsure nodes: rose, so they read apart from the orange ghost. */
export const UNSURE_COLOR = "#f43f5e";

export interface NewInstanceGhost {
  /** Per skeleton node, in image coords; null = not placed. */
  nodes: Array<{ x: number; y: number; unsure: boolean } | null>;
  edges: Array<[number, number]>;
}

export function renderNewInstanceGhosts(
  ctx: CanvasRenderingContext2D,
  ghosts: NewInstanceGhost[],
  opts: { zoom: number; markerSize: number },
): void {
  const z = opts.zoom;
  const r = (opts.markerSize + 2) / z;
  for (const g of ghosts) {
    ctx.save();
    ctx.lineCap = "round";
    ctx.strokeStyle = PROPOSAL_COLOR;
    ctx.globalAlpha = 0.85;
    ctx.lineWidth = 2 / z;
    ctx.setLineDash([5 / z, 4 / z]);
    for (const [a, b] of g.edges) {
      const p = g.nodes[a];
      const q = g.nodes[b];
      if (!p || !q) continue;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(q.x, q.y);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 0.95;
    for (const n of g.nodes) {
      if (!n) continue;
      ctx.strokeStyle = n.unsure ? UNSURE_COLOR : PROPOSAL_COLOR;
      ctx.lineWidth = (n.unsure ? 2.5 : 2) / z;
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.unsure ? r * 1.5 : r, 0, Math.PI * 2);
      ctx.stroke();
      if (n.unsure) {
        ctx.fillStyle = UNSURE_COLOR;
        ctx.font = `bold ${(opts.markerSize + 8) / z}px sans-serif`;
        ctx.textBaseline = "bottom";
        ctx.fillText("?", n.x + r * 1.4, n.y - r * 1.2);
      }
    }
    ctx.restore();
  }
}
