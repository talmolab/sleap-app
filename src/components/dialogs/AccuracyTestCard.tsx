/**
 * The accuracy test in "AI suggested changes": while one runs, how many of its
 * frames the AI app has answered (their poses are hidden from AI apps), with
 * Stop; once finished, its scores: overall, per keypoint (worst first), and how
 * accurate the nodes it was sure of were compared with the unsure ones.
 */
import { Button } from "@/components/ui/button";
import { selfNamed } from "@/automation/clients";
import { useAccuracyTestStore } from "@/stores/accuracyTestStore";
import { toast } from "@/lib/notify";
import { useAiChangeStore } from "@/stores/aiChangeStore";

const pct = (v: number | null) => (v === null ? "—" : `${Math.round(v * 100)}%`);
const px = (v: number | null) => (v === null ? "—" : `${v.toFixed(1)} px`);

export function AccuracyTestCard() {
  const test = useAccuracyTestStore((s) => s.test);
  if (!test || test.status === "stopped") return null;
  const who = selfNamed(test.client);

  if (test.status === "running") {
    return (
      <div className="rounded border border-sky-500/40 p-2 text-xs" data-testid="accuracy-test">
        <div className="flex items-center gap-2">
          <span className="font-medium">Accuracy test</span>
          <span className="text-muted-foreground">by {who}</span>
          <span className="ml-auto text-sky-400">running</span>
        </div>
        <p className="mt-1 text-[11px] text-muted-foreground">
          {test.answers.size} of {test.frames.length} frames answered. Until it ends, AI apps can't see the poses on these frames;
          you still can.
        </p>
        <Button size="sm" variant="ghost" className="mt-1 h-6 text-[11px]" onClick={() => useAccuracyTestStore.getState().stop()}>
          Stop test
        </Button>
      </div>
    );
  }

  const r = test.report;
  if (!r) return null;
  const rows = [...r.byNode].filter((n) => n.scored > 0).sort((a, b) => a.hits / a.scored - b.hits / b.scored);
  return (
    <div className="rounded border border-border p-2 text-xs" data-testid="accuracy-test">
      <div className="flex items-center gap-2">
        <span className="font-medium">Accuracy test</span>
        <span className="text-muted-foreground">by {who}</span>
        <Button size="sm" variant="ghost" className="ml-auto h-6 text-[11px]" onClick={() => useAccuracyTestStore.getState().clear()}>
          Dismiss
        </Button>
      </div>
      <p className="mt-1">
        <span className="text-base font-semibold" data-testid="accuracy-test-pck">
          {pct(r.overall.pck)}
        </span>{" "}
        of your labeled keypoints placed within {r.cutoff * 100}% of the animal&apos;s size · median error {px(r.overall.medianErrorPx)}
      </p>
      <p className="text-[11px] text-muted-foreground">
        {r.framesScored} frame(s) scored{r.framesWithoutAnswer ? `, ${r.framesWithoutAnswer} not answered` : ""} · found{" "}
        {r.animals.found} of {r.animals.labeled} animals{r.animals.extra ? ` · ${r.animals.extra} extra` : ""}
        {r.placedButNotLabeled ? ` · ${r.placedButNotLabeled} node(s) placed that you left unlabeled` : ""}
      </p>
      {r.confidence && (
        <p className="text-[11px] text-muted-foreground" data-testid="accuracy-test-confidence">
          Nodes it was sure of (≥ {r.confidence.threshold}): {pct(r.confidence.sure.pck)} of {r.confidence.sure.scored} · unsure:{" "}
          {pct(r.confidence.unsure.pck)} of {r.confidence.unsure.scored}
        </p>
      )}
      <table className="mt-1 w-full text-[11px]">
        <thead className="text-muted-foreground">
          <tr>
            <th className="text-left font-normal">Keypoint (worst first)</th>
            <th className="text-right font-normal">Within</th>
            <th className="text-right font-normal">Median error</th>
            <th className="text-right font-normal">Not placed</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((n) => (
            <tr key={n.node}>
              <td>{n.node}</td>
              <td className="text-right">
                {pct(n.hits / n.scored)} <span className="text-muted-foreground">({n.hits}/{n.scored})</span>
              </td>
              <td className="text-right">{px(n.medianErrorPx)}</td>
              <td className="text-right">{n.notPlaced || ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// "<AI app> finished an accuracy test: 72%" toast.
useAccuracyTestStore.subscribe((s, prev) => {
  if (typeof window === "undefined") return;
  const t = s.test;
  if (!t || t.status !== "finished" || prev.test?.status === "finished" || !t.report) return;
  toast.info(`${selfNamed(t.client)} finished an accuracy test: ${pct(t.report.overall.pck)}`, {
    id: "accuracy-test",
    description: "How close its poses came to your labels.",
    duration: 15_000,
    action: { label: "View", onClick: () => useAiChangeStore.getState().setOpen(true) },
  });
});
