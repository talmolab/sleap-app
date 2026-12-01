/**
 * Labels ▸ Regions of Interest ▸ Static Node to ROI… (also the Skeleton
 * panel's "Treat as static ROI…" on a 1-node skeleton).
 *
 * Lists every 1-node skeleton × video with instances, how far its node
 * wanders across the video (sampled, user + predicted), and pre-ticks the ones
 * that barely move. Applying adds one static point ROI per ticked row at the
 * node's median position, optionally removing those instances — one undo step.
 */
import { useEffect, useMemo, useState } from "react";
import { useAppStore } from "@/stores/appStore";
import { commandContext } from "@/commands";
import { ConvertStaticNodesToRois } from "@/commands/staticNodeRoiCommands";
import { findStaticNodeCandidates, type StaticNodeCandidate } from "@/lib/staticNodeRois";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

/** File name of a video, for the table. */
function videoName(c: StaticNodeCandidate): string {
  const f = c.video.filename;
  const path = Array.isArray(f) ? String(f[0] ?? "") : String(f ?? "");
  return path.split(/[\\/]/).pop() || path;
}

const px = (v: number) => (Number.isFinite(v) ? `${v.toFixed(1)} px` : "—");

export function StaticNodeRoiDialog() {
  const open = useAppStore((s) => s.staticNodeRoiOpen);
  const labels = useAppStore((s) => s.labels);
  const overlayVersion = useAppStore((s) => s.overlayVersion);
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const [removeInstances, setRemoveInstances] = useState(true);

  const candidates = useMemo(() => {
    void overlayVersion;
    return open && labels ? findStaticNodeCandidates(labels) : [];
  }, [open, labels, overlayVersion]);

  // Each time it opens, tick the rows that barely move.
  useEffect(() => {
    if (!open) return;
    setChecked(new Set(candidates.flatMap((c, i) => (c.isStatic ? [i] : []))));
    // Only on open: later edits shouldn't reset the user's ticks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const close = () => useAppStore.getState().set("staticNodeRoiOpen", false);
  const picked = candidates.filter((_, i) => checked.has(i));
  const nInstances = picked.reduce((a, c) => a + c.instances, 0);
  const apply = async () => {
    await commandContext.execute(ConvertStaticNodesToRois, {
      targets: picked.map((c) => ({ skeleton: c.skeleton, video: c.video })),
      removeInstances,
    });
    close();
  };
  const toggle = (i: number) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });

  return (
    <Dialog open={open} onOpenChange={(o) => !o && close()}>
      <DialogContent className="sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle>Static Node to ROI</DialogTitle>
          <DialogDescription>
            A one-node skeleton that doesn&apos;t move (a water spout, a lever) can be kept as one static point
            ROI per video instead, at the node&apos;s median position. Spread is how far the node wanders from
            there (95% of its positions, sampled across the video).
          </DialogDescription>
        </DialogHeader>
        {candidates.length === 0 ? (
          <p className="py-2 text-sm text-muted-foreground">
            No one-node skeleton has instances in this project.
          </p>
        ) : (
          <div className="max-h-72 overflow-auto text-sm">
            <table className="w-full border-separate border-spacing-0 text-xs">
              <thead className="sticky top-0 bg-background text-muted-foreground">
                <tr>
                  <th className="border-b px-1.5 py-1 text-left font-normal" />
                  <th className="border-b px-1.5 py-1 text-left font-normal">Skeleton</th>
                  <th className="border-b px-1.5 py-1 text-left font-normal">Video</th>
                  <th className="border-b px-1.5 py-1 text-right font-normal" title="Instances on this video (user + predicted)">
                    Instances
                  </th>
                  <th className="border-b px-1.5 py-1 text-right font-normal" title="Median position (px)">
                    Position
                  </th>
                  <th
                    className="border-b px-1.5 py-1 text-right font-normal"
                    title="95% of the node's positions are this close to the median"
                  >
                    Spread
                  </th>
                  <th className="border-b px-1.5 py-1 text-left font-normal">Verdict</th>
                </tr>
              </thead>
              <tbody>
                {candidates.map((c, i) => (
                  <tr key={i} className="cursor-pointer hover:bg-muted/50" onClick={() => toggle(i)}>
                    <td className="px-1.5 py-1">
                      <input
                        type="checkbox"
                        aria-label={`Convert ${c.skeleton.name} on ${videoName(c)}`}
                        checked={checked.has(i)}
                        onChange={() => toggle(i)}
                        onClick={(e) => e.stopPropagation()}
                      />
                    </td>
                    <td className="px-1.5 py-1">{c.skeleton.name}</td>
                    <td className="max-w-40 truncate px-1.5 py-1" title={videoName(c)}>
                      {videoName(c)}
                    </td>
                    <td className="px-1.5 py-1 text-right tabular-nums">{c.instances}</td>
                    <td className="px-1.5 py-1 text-right tabular-nums">
                      {c.samples > 0 ? `${c.median[0].toFixed(0)}, ${c.median[1].toFixed(0)}` : "—"}
                    </td>
                    <td className="px-1.5 py-1 text-right tabular-nums">{px(c.spread)}</td>
                    <td className="px-1.5 py-1">
                      {c.samples === 0
                        ? "no placed points"
                        : c.isStatic
                          ? "barely moves"
                          : c.samples < 3
                            ? "too few points"
                            : `moves (> ${c.tolerance.toFixed(0)} px)`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={removeInstances} onChange={(e) => setRemoveInstances(e.target.checked)} />
          Also remove these instances ({nInstances}), user and predicted
        </label>
        <DialogFooter>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button onClick={apply} disabled={picked.length === 0}>
            Add {picked.length} static ROI{picked.length === 1 ? "" : "s"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
