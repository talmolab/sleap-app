/**
 * Live charts for a box detector in the Training Monitor (#659): validation
 * box metrics on the evaluated epochs (mAP, AP50, AP75, mean IoU) and the
 * detector's loss terms per epoch, from sleap-nn's `epoch_end` messages.
 * Nothing renders for a pose model, or before the first epoch ends.
 */
import { useMemo } from "react";
import type { ModelProgress } from "@/stores/trainingStore";
import { boxEvalSeries, boxLossSeries } from "@/lib/boxMonitor";
import { MiniLineChart, type MiniSeries } from "@/components/charts/MiniLineChart";

const COLORS = ["#3b82f6", "#f97316", "#10b981", "#a855f7", "#ef4444", "#eab308", "#14b8a6", "#ec4899", "#64748b", "#84cc16"];

export function BoxTrainingCharts({ model }: { model: ModelProgress }) {
  const { evalSeries, lossSeries, lossMax } = useMemo(() => {
    const toMini = (s: ReturnType<typeof boxEvalSeries>): MiniSeries[] =>
      s.map((x, i) => ({ label: x.label, color: COLORS[i % COLORS.length], x: x.x, y: x.y, dots: x.x.length < 30 }));
    const lossSeries = toMini(boxLossSeries(model.epochSamples));
    const lossMax = Math.max(0, ...lossSeries.flatMap((s) => s.y).filter((v): v is number => typeof v === "number" && Number.isFinite(v)));
    return { evalSeries: toMini(boxEvalSeries(model.epochSamples)), lossSeries, lossMax: lossMax > 0 ? lossMax * 1.05 : 1 };
  }, [model.epochSamples]);
  if (evalSeries.length === 0 && lossSeries.length === 0) return null;
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-4" data-testid="box-training-charts">
      {evalSeries.length > 0 && (
        <div>
          <div className="text-xs font-semibold text-foreground mb-1">Validation box metrics</div>
          <MiniLineChart ariaLabel="Validation box metrics per epoch" series={evalSeries} xLabel="Epoch" yLabel="Score" formatX={(v) => String(Math.round(v))} />
        </div>
      )}
      {lossSeries.length > 0 && (
        <div>
          <div className="text-xs font-semibold text-foreground mb-1">Box loss terms</div>
          <MiniLineChart ariaLabel="Box detector loss terms per epoch" series={lossSeries} yDomain={[0, lossMax]} xLabel="Epoch" yLabel="Loss" formatX={(v) => String(Math.round(v))} />
        </div>
      )}
    </div>
  );
}
