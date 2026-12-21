/**
 * An AI app's proposed boxes on the frame on screen, drawn dashed in their
 * category's color with a caption (category and how sure it is), so they read
 * apart from the frame's own boxes before accepting. A box the user unticked
 * (accepting the frame drops it) is faded; one waiting on a new category says
 * so. Nothing here is a box: it can't be selected or dragged.
 */

export interface BoxGhost {
  /** The proposal it draws. */
  id: string;
  /** Corners in image coords: [x1, y1, x2, y2]. */
  rect: [number, number, number, number];
  /** `#rrggbb`. */
  color: string;
  caption: string;
  /** Unticked: faded. */
  picked: boolean;
}

export function renderBoxGhosts(ctx: CanvasRenderingContext2D, ghosts: readonly BoxGhost[], opts: { zoom: number; showLabels?: boolean }): void {
  const z = opts.zoom;
  for (const g of ghosts) {
    const [x1, y1, x2, y2] = g.rect;
    ctx.save();
    ctx.globalAlpha = g.picked ? 0.95 : 0.4;
    ctx.strokeStyle = g.color;
    ctx.lineWidth = 2 / z;
    ctx.setLineDash([6 / z, 4 / z]);
    ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
    if (opts.showLabels !== false && g.caption) {
      const size = 12 / z;
      ctx.setLineDash([]);
      ctx.font = `${size}px sans-serif`;
      const w = ctx.measureText(g.caption).width + 6 / z;
      const h = size + 4 / z;
      const top = y1 - h >= 0 ? y1 - h : y1;
      ctx.fillStyle = g.color;
      ctx.fillRect(x1, top, w, h);
      ctx.fillStyle = "#000";
      ctx.textBaseline = "middle";
      ctx.fillText(g.caption, x1 + 3 / z, top + h / 2);
    }
    ctx.restore();
  }
}
