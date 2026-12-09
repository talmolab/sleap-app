/**
 * Small SVG charts for the model evaluation window: grouped per-node bars, the
 * node × frame error heatmap, and the shared error colour legend. Static SVG
 * (like MiniLineChart) keeps them crisp and theme-aware via currentColor.
 */
import { errorColor, type ErrorHeatmap } from "@/lib/metrics/evaluation";

/** A titled, bordered box around one chart. */
export function ChartCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-md border border-border/50 p-2.5">
      <div className="text-xs font-semibold text-foreground mb-1">{title}</div>
      {children}
    </div>
  );
}

export interface BarSeries {
  label: string;
  color: string;
  /** One value per node; null draws no bar. */
  values: (number | null)[];
  /** Optional ± spread per node (e.g. a standard deviation), drawn as a whisker. */
  spread?: (number | null)[];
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
                const sp = s.spread?.[i];
                const hasSpread = typeof sp === "number" && Number.isFinite(sp) && sp > 0;
                const midY = y + (barH - 1.5) / 2;
                // The whisker runs v ± spread (clipped to the axis); the label sits past it.
                const hiX = labelW + scale(hasSpread ? v + sp : v);
                const loX = labelW + scale(hasSpread ? Math.max(0, v - sp) : v);
                return (
                  <g key={s.label}>
                    <rect x={labelW} y={y} width={Math.max(1, scale(v))} height={barH - 1.5} fill={s.color} rx={1.5}>
                      <title>{`${s.label} · ${node}: ${format(v)}${hasSpread ? ` ± ${format(sp)}` : ""}`}</title>
                    </rect>
                    {hasSpread && (
                      <g stroke="currentColor" strokeOpacity={0.7} strokeWidth={0.8} data-whisker>
                        <line x1={loX} x2={hiX} y1={midY} y2={midY} />
                        <line x1={loX} x2={loX} y1={midY - 2} y2={midY + 2} />
                        <line x1={hiX} x2={hiX} y1={midY - 2} y2={midY + 2} />
                      </g>
                    )}
                    <text x={hiX + 4} y={y + barH - 2.5} fontSize={8.5} fill="currentColor">
                      {format(v)}
                      {hasSpread ? ` ± ${format(sp)}` : ""}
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

/**
 * Rows = nodes, columns = frame ranges. Cell colour = mean error (capped at
 * `cap`), or with `hitRate`, the fraction of nodes under the PCK threshold
 * (1 green, 0 red).
 */
export function ErrorHeatmapChart({
  heatmap,
  nodes,
  cap,
  hitRate = false,
  ariaLabel,
  onCellClick,
}: {
  heatmap: ErrorHeatmap;
  nodes: string[];
  cap: number;
  hitRate?: boolean;
  ariaLabel: string;
  /** Makes cells with data clickable. */
  onCellClick?: (node: number, column: number) => void;
}) {
  const colorOf = (v: number) => errorColor(hitRate ? 1 - v : cap > 0 ? v / cap : 0);
  const formatOf = (v: number) => (hitRate ? `${Math.round(v * 100)}% under the threshold` : `${v.toFixed(1)} px`);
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
                fill={v === null ? "currentColor" : colorOf(v)}
                fillOpacity={v === null ? 0.08 : 1}
                className={v !== null && onCellClick ? "cursor-pointer" : undefined}
                onClick={v !== null && onCellClick ? () => onCellClick(j, c) : undefined}
              >
                <title>{`${node} · frames ${a}–${b}: ${v === null ? "no data" : formatOf(v)}`}</title>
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

/** A model's node-visibility counts (sleap-nn `visibility_metrics`). */
export interface VisibilityCounts {
  label: string;
  color: string;
  tp: number;
  fn: number;
  fp: number;
  tn: number;
}

/**
 * One 2×2 confusion matrix per model: whether each node is visible in the
 * ground truth (rows) against whether the model predicted it (columns).
 * Agreement cells are tinted green, disagreement red, by their share of the
 * row.
 */
export function VisibilityMatrix({ models }: { models: VisibilityCounts[] }) {
  return (
    <div className="flex flex-wrap gap-4">
      {models.map((m) => {
        const rows = [
          { gt: "Visible", cells: [{ v: m.tp, ok: true, name: "true positives" }, { v: m.fn, ok: false, name: "false negatives" }] },
          { gt: "Not visible", cells: [{ v: m.fp, ok: false, name: "false positives" }, { v: m.tn, ok: true, name: "true negatives" }] },
        ];
        return (
          <table key={m.label} className="text-[11px] border-collapse" aria-label={`Node visibility · ${m.label}`}>
            <caption className="text-left pb-1">
              <span className="inline-flex items-center gap-1.5 max-w-[240px]">
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: m.color }} />
                <span className="truncate">{m.label}</span>
              </span>
            </caption>
            <thead>
              <tr>
                <th className="px-1.5 py-0.5 text-left font-normal text-muted-foreground">Ground truth ↓ · Predicted →</th>
                <th className="px-1.5 py-0.5 font-normal text-muted-foreground">Visible</th>
                <th className="px-1.5 py-0.5 font-normal text-muted-foreground">Not visible</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const total = r.cells[0].v + r.cells[1].v;
                return (
                  <tr key={r.gt}>
                    <th className="px-1.5 py-0.5 text-left font-normal text-muted-foreground">{r.gt}</th>
                    {r.cells.map((c) => {
                      const share = total > 0 ? c.v / total : 0;
                      return (
                        <td
                          key={c.name}
                          title={`${c.name}: ${c.v}`}
                          className="px-2 py-1 text-right font-mono tabular-nums border border-border/40"
                          style={{
                            background: `color-mix(in srgb, ${errorColor(c.ok ? 0 : 1)} ${Math.round(share * 45)}%, transparent)`,
                          }}
                        >
                          {c.v}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        );
      })}
    </div>
  );
}
