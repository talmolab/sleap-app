/**
 * Small SVG charts for the model evaluation window: grouped per-node bars, the
 * node × frame error heatmap, and the shared error colour legend. Static SVG
 * (like MiniLineChart) keeps them crisp and theme-aware via currentColor.
 */
import { errorColor, type ErrorHeatmap } from "@/lib/metrics/evaluation";

export interface BarSeries {
  label: string;
  color: string;
  /** One value per node; null draws no bar. */
  values: (number | null)[];
}

/** Horizontal bars, one row per node and one bar per model. */
export function NodeBarChart({
  nodes,
  series,
  max,
  format,
  ariaLabel,
}: {
  nodes: string[];
  series: BarSeries[];
  /** Value at the right edge. */
  max: number;
  format: (v: number) => string;
  ariaLabel: string;
}) {
  const labelW = 84;
  const valueW = 46;
  const width = 360;
  const barH = Math.max(5, Math.min(12, 22 / Math.max(1, series.length)));
  const rowH = barH * series.length + 8;
  const height = nodes.length * rowH + 6;
  const plotW = width - labelW - valueW;
  const scale = (v: number) => (max > 0 ? (Math.min(v, max) / max) * plotW : 0);
  return (
    <figure className="m-0">
      <svg viewBox={`0 0 ${width} ${height}`} width="100%" role="img" aria-label={ariaLabel} className="text-muted-foreground">
        {nodes.map((node, i) => {
          const top = 3 + i * rowH;
          return (
            <g key={node} data-node={node}>
              <text x={labelW - 6} y={top + (rowH - 8) / 2 + 3} fontSize={9.5} textAnchor="end" fill="currentColor">
                {node}
              </text>
              <line x1={labelW} x2={labelW} y1={top} y2={top + rowH - 8} stroke="currentColor" strokeOpacity={0.3} />
              {series.map((s, k) => {
                const v = s.values[i];
                const y = top + k * barH;
                if (v === null || !Number.isFinite(v)) {
                  return (
                    <text key={s.label} x={labelW + 4} y={y + barH - 1} fontSize={8} fill="currentColor" opacity={0.6}>
                      no data
                    </text>
                  );
                }
                return (
                  <g key={s.label}>
                    <rect x={labelW} y={y} width={Math.max(1, scale(v))} height={barH - 1.5} fill={s.color} rx={1.5}>
                      <title>{`${s.label} · ${node}: ${format(v)}`}</title>
                    </rect>
                    <text x={labelW + scale(v) + 4} y={y + barH - 2.5} fontSize={8.5} fill="currentColor">
                      {format(v)}
                    </text>
                  </g>
                );
              })}
            </g>
          );
        })}
      </svg>
    </figure>
  );
}

/** The green → red error scale, labelled with its range. */
export function ErrorScaleLegend({ low, high }: { low: string; high: string }) {
  return (
    <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
      <span>{low}</span>
      <span
        className="inline-block h-2 w-24 rounded-sm"
        style={{ background: `linear-gradient(to right, ${errorColor(0)}, ${errorColor(0.5)}, ${errorColor(1)})` }}
      />
      <span>{high}</span>
    </div>
  );
}

/** Rows = nodes, columns = frame ranges; cell colour = mean error (capped at `cap`). */
export function ErrorHeatmapChart({
  heatmap,
  nodes,
  cap,
  ariaLabel,
  onCellClick,
}: {
  heatmap: ErrorHeatmap;
  nodes: string[];
  cap: number;
  ariaLabel: string;
  /** Makes cells with data clickable. */
  onCellClick?: (node: number, column: number) => void;
}) {
  const labelW = 84;
  const width = 720;
  const rowH = 16;
  const ncol = heatmap.columns.length;
  const cellW = ncol > 0 ? (width - labelW) / ncol : 0;
  const height = nodes.length * rowH + 16;
  const first = heatmap.columns[0]?.[0];
  const last = heatmap.columns[ncol - 1]?.[1];
  return (
    <svg viewBox={`0 0 ${width} ${height}`} width="100%" role="img" aria-label={ariaLabel} className="text-muted-foreground">
      {nodes.map((node, j) => (
        <g key={node}>
          <text x={labelW - 6} y={j * rowH + rowH / 2 + 3} fontSize={9.5} textAnchor="end" fill="currentColor">
            {node}
          </text>
          {heatmap.columns.map(([a, b], c) => {
            const v = heatmap.cells[j]?.[c] ?? null;
            return (
              <rect
                key={c}
                x={labelW + c * cellW}
                y={j * rowH}
                width={Math.max(0.5, cellW - 0.5)}
                height={rowH - 1}
                fill={v === null ? "currentColor" : errorColor(cap > 0 ? v / cap : 0)}
                fillOpacity={v === null ? 0.08 : 1}
                className={v !== null && onCellClick ? "cursor-pointer" : undefined}
                onClick={v !== null && onCellClick ? () => onCellClick(j, c) : undefined}
              >
                <title>{`${node} · frames ${a}–${b}: ${v === null ? "no data" : `${v.toFixed(1)} px`}`}</title>
              </rect>
            );
          })}
        </g>
      ))}
      {ncol > 0 && (
        <>
          <text x={labelW} y={height - 3} fontSize={9} fill="currentColor">
            frame {first}
          </text>
          <text x={width} y={height - 3} fontSize={9} textAnchor="end" fill="currentColor">
            frame {last}
          </text>
        </>
      )}
    </svg>
  );
}
