/**
 * Box evaluation by category, in the metrics window: a table of each
 * category's scores plus an "All" row (sleap-nn's own overall numbers), and a
 * category choice that filters the window's charts and scalar list.
 */
import type { BboxMetrics } from "@/lib/metrics/types";
import type { BoxCategoryBreakdown, BoxCategoryRow } from "@/lib/boxEvalByCategory";
import { breakdownMatchesSleapNn } from "@/lib/boxEvalByCategory";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

/** The category choice meaning every category (the overall numbers). */
export const ALL_CATEGORIES = "__all__";

function Swatch({ color }: { color: string }) {
  return <span className="inline-block size-2.5 shrink-0 rounded-sm" style={{ backgroundColor: color }} aria-hidden />;
}

/**
 * Which category the window shows. A plain select for now, kept small so it
 * can be swapped for the app's searchable picker.
 */
export function BoxCategorySelect({
  breakdown,
  value,
  onChange,
}: {
  breakdown: BoxCategoryBreakdown;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="h-7 w-48 text-xs" aria-label="Category" data-testid="box-category-select">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL_CATEGORIES}>All categories</SelectItem>
        {breakdown.rows.map((r) => (
          <SelectItem key={r.name} value={r.name}>
            <span className="flex items-center gap-2">
              <Swatch color={r.color} />
              {r.name}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const fmt = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(3) : "—");

/**
 * A box category's scores in the shape of sleap-nn's overall box metrics, so
 * the window's scalar list and charts can show one category.
 */
export function categoryAsBboxMetrics(row: BoxCategoryRow, overall: BboxMetrics): BboxMetrics {
  return {
    ...overall,
    mAP: row.mAP,
    AP50: row.AP50,
    AP75: row.AP75,
    AR: row.AR,
    precision: row.precision,
    recall: row.recall,
    f1: row.f1,
    meanIoU: row.meanIoU,
    tp: row.tp,
    fp: row.fp,
    fn: row.fn,
    nGt: row.nGt,
    nPred: row.nPred,
    categories: [row.name],
    apPerClass: [row.ap],
    arPerClass: [row.ar],
    prCurve: row.prCurve,
  };
}

/** Each category's scores, then "All" (sleap-nn's overall). Clicking a row picks it. */
export function BoxCategoryTable({
  breakdown,
  overall,
  selected,
  onSelect,
}: {
  breakdown: BoxCategoryBreakdown;
  overall: BboxMetrics;
  selected: string;
  onSelect: (value: string) => void;
}) {
  const at = overall.f1Threshold !== null ? ` (score ≥ ${overall.f1Threshold.toFixed(2)})` : "";
  const rows: { key: string; name: string; color: string | null; r: Pick<BboxMetrics, "nGt" | "nPred" | "tp" | "fp" | "fn" | "precision" | "recall" | "mAP"> }[] = [
    ...breakdown.rows.map((r) => ({ key: r.name, name: r.name, color: r.color, r })),
    { key: ALL_CATEGORIES, name: "All", color: null, r: overall },
  ];
  const ignored = breakdown.ignoredCategory;
  return (
    <div data-testid="box-category-table">
      <table className="w-full text-[12px] tabular-nums select-text">
        <thead>
          <tr className="text-muted-foreground border-b border-border/50">
            <th className="text-left font-medium py-1 pr-2">Category</th>
            <th className="text-right font-medium px-1.5" title="Ground-truth boxes">GT</th>
            <th className="text-right font-medium px-1.5" title="Predicted boxes scored">Pred</th>
            <th className="text-right font-medium px-1.5" title="True positives">TP</th>
            <th className="text-right font-medium px-1.5" title="False positives">FP</th>
            <th className="text-right font-medium px-1.5" title="False negatives (misses)">FN</th>
            <th className="text-right font-medium px-1.5">Precision</th>
            <th className="text-right font-medium px-1.5">Recall</th>
            <th className="text-right font-medium pl-1.5" title="AP over IoU 0.50:0.95">mAP</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ key, name, color, r }) => (
            <tr
              key={key}
              onClick={() => onSelect(key)}
              aria-selected={selected === key}
              className={cn(
                "cursor-pointer border-b border-border/25 hover:bg-muted/50",
                selected === key && "bg-muted",
                key === ALL_CATEGORIES && "font-semibold border-t border-border/60",
              )}
            >
              <td className="py-1 pr-2">
                <span className="flex items-center gap-2">
                  {color && <Swatch color={color} />}
                  <span className="truncate">{name}</span>
                </span>
              </td>
              <td className="text-right px-1.5 font-mono">{r.nGt}</td>
              <td className="text-right px-1.5 font-mono">{r.nPred}</td>
              <td className="text-right px-1.5 font-mono">{r.tp}</td>
              <td className="text-right px-1.5 font-mono">{r.fp}</td>
              <td className="text-right px-1.5 font-mono">{r.fn}</td>
              <td className="text-right px-1.5 font-mono">{fmt(r.precision)}</td>
              <td className="text-right px-1.5 font-mono">{fmt(r.recall)}</td>
              <td className="text-right pl-1.5 font-mono">{fmt(r.mAP)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-1.5 text-[11px] text-muted-foreground">
        Boxes match only boxes of their own category. TP / FP / FN, precision and recall are at IoU 0.50 and the overall
        score threshold{at}, so the categories add up to All. All is sleap-nn's overall: its mAP is the mean over
        categories, its precision and recall pool every category's boxes.
      </p>
      {ignored && (
        <p className="mt-1 text-[11px] text-muted-foreground">
          {ignored.nGt} ignore-region box{ignored.nGt === 1 ? "" : "es"} ("{ignored.name}") have no row; sleap-nn eval
          still scores them as their own class, so All counts them.
        </p>
      )}
      {!breakdownMatchesSleapNn(breakdown, overall) && (
        <p className="mt-1 text-[11px] text-amber-500">
          The app paired frames differently from sleap-nn (its counts: TP {breakdown.overall.tp}, FP{" "}
          {breakdown.overall.fp}, FN {breakdown.overall.fn}), so the categories may not add up to All exactly.
        </p>
      )}
    </div>
  );
}
