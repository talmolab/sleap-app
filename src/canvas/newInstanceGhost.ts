/**
 * An AI agent's proposed new instances on the frame on screen, drawn as ghosts
 * in its colour (PROPOSAL_COLOR): dashed edges, a ring on each node it is sure
 * of, and a larger rose ring on each node it is unsure of, so the nodes that
 * need a look stand out before accepting. Each node is named beside it, as on
 * a pose (same size, same View switch), so the placement can be checked node
 * by node; an unsure node's name is rose and ends in "?". A node the user
 * unpicked (it won't be placed) is faded; the one they point at in the review
 * list gets a white ring. A hidden node (a best guess at a part the AI agent
 * can't see; it will be placed as not visible) has a dashed ring. Nothing
 * here is a pose: the ghost can't be selected or dragged.
 */
import { PROPOSAL_COLOR } from "./proposalGhost";

/** Unsure nodes: rose, so they read apart from the orange ghost. */
export const UNSURE_COLOR = "#f43f5e";

export interface NewInstanceGhost {
  /** The proposal it draws. */
  id: string;
  /** Per skeleton node, in image coords; null = not placed. */
  nodes: Array<{ x: number; y: number; unsure: boolean; picked?: boolean; hover?: boolean; hidden?: boolean } | null>;
  edges: Array<[number, number]>;
  /** Node names, in skeleton order. */
  names: string[];
}

/** The ghost node within `threshold` (image coords) of (x, y), nearest first; null if none. */
export function hitGhostNode(ghosts: readonly NewInstanceGhost[], x: number, y: number, threshold: number): { id: string; node: string } | null {
  let best: { id: string; node: string } | null = null;
  let bestD = threshold;
  for (const g of ghosts) {
    for (let i = 0; i < g.nodes.length; i++) {
      const n = g.nodes[i];
      if (!n) continue;
      const d = Math.hypot(n.x - x, n.y - y);
      if (d <= bestD) {
        bestD = d;
        best = { id: g.id, node: g.names[i] };
      }
    }
  }
  return best;
}

export function renderNewInstanceGhosts(
  ctx: CanvasRenderingContext2D,
  ghosts: NewInstanceGhost[],
  opts: { zoom: number; markerSize: number; showLabels?: boolean; nodeLabelSize?: number },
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
    for (const n of g.nodes) {
      if (!n) continue;
      ctx.globalAlpha = n.picked === false ? 0.35 : 0.95;
      ctx.strokeStyle = n.unsure ? UNSURE_COLOR : PROPOSAL_COLOR;
      ctx.lineWidth = (n.unsure ? 2.5 : 2) / z;
      if (n.hidden) ctx.setLineDash([2 / z, 2 / z]);
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.unsure ? r * 1.5 : r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      if (n.hover) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 2 / z;
        ctx.beginPath();
        ctx.arc(n.x, n.y, (n.unsure ? r * 1.5 : r) + 4 / z, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    if (opts.showLabels !== false) {
      const fontSize = (opts.nodeLabelSize ?? 12) / z;
      const pad = 2 / z;
      ctx.font = `bold ${fontSize}px sans-serif`;
      ctx.textAlign = "left";
      ctx.textBaseline = "bottom";
      g.nodes.forEach((n, i) => {
        if (!n) return;
        const text = n.unsure ? `${g.names[i] ?? ""} ?` : (g.names[i] ?? "");
        // Beside the ring, like a pose's node name, on a dark backing so it reads on bright footage.
        const x = n.x + (n.unsure ? r * 1.5 : r) + pad;
        const y = n.y - pad;
        ctx.globalAlpha = n.picked === false ? 0.45 : 1;
        ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
        ctx.fillRect(x - pad, y - fontSize - pad, ctx.measureText(text).width + pad * 2, fontSize + pad * 2);
        ctx.fillStyle = n.unsure ? UNSURE_COLOR : PROPOSAL_COLOR;
        ctx.fillText(text, x, y);
      });
    }
    ctx.restore();
  }
}
