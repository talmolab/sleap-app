/**
 * Over the video, while the frame on screen has new instances an AI app
 * proposed: one row per proposal with its unsure nodes, Accept, "Sure nodes
 * only" (unsure nodes left unplaced, for you to place), Reject, and Next to go
 * to the next frame of this video with a pending proposal — so suggested
 * frames can be reviewed one after another on the main frame, without the
 * list ("Review" on the AI app's toast starts here, at the first one). On a
 * frame with none, while other frames of the video still have some, it shrinks
 * to that Next line. It counts the proposals left to review. The proposals themselves are drawn on the canvas as ghosts.
 */
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { selfNamed } from "@/automation/clients";
import { canAcceptSureOnly, changeState, pendingInstances, useAiChangeStore, type AiChange } from "@/stores/aiChangeStore";
import { useAppStore } from "@/stores/appStore";
import { acceptChange, goToChange, unsureText } from "@/components/dialogs/AiChangesDialog";

/** The next pending new instance on `video` after `frameIdx` (wrapping), if any. */
export function nextPendingInstance(changes: readonly AiChange[], video: unknown, frameIdx: number): AiChange | null {
  const on = changes
    .filter((c) => c.kind === "instance" && c.video === video && c.frameIdx !== frameIdx && changeState(c) === "pending")
    .sort((a, b) => a.frameIdx - b.frameIdx);
  return on.find((c) => c.frameIdx > frameIdx) ?? on[0] ?? null;
}

export function AiInstanceReviewBar({ proposals }: { proposals: AiChange[] }) {
  const threshold = useAiChangeStore((s) => s.threshold);
  const changes = useAiChangeStore((s) => s.changes);
  const video = useAppStore((s) => s.video);
  const frameIdx = useAppStore((s) => s.frameIdx);
  // An edit can make a proposal outdated.
  useAppStore((s) => s.editSeq);
  const [busy, setBusy] = useState(false);
  const next = nextPendingInstance(changes, video, frameIdx);
  if (proposals.length === 0 && !next) return null;
  const left = pendingInstances(changes).length;

  const run = async (fn: () => Promise<unknown> | void) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="absolute top-2 right-2 z-20 w-72 max-w-[calc(100%-1rem)] space-y-1 rounded-md bg-black/75 p-2 text-[11px] text-white pointer-events-auto"
      data-testid="ai-instance-review"
      onMouseDown={(e) => e.stopPropagation()}
    >
      {proposals.map((c) => {
        const unsure = unsureText(c, threshold);
        return (
          <div key={c.id} className="space-y-1">
            {/* One line; the reason in full on hover (and in All suggestions). */}
            <div className="truncate" title={c.reason}>
              <span className="font-medium text-orange-300">{selfNamed(c.client)}</span> suggests a new instance
              {c.reason ? <span className="text-white/70"> · {c.reason}</span> : null}
            </div>
            {unsure && <div className="text-rose-300">Unsure: {unsure}</div>}
            <div className="flex gap-1">
              <Button size="sm" className="h-6 text-[11px]" disabled={busy} onClick={() => void run(() => acceptChange(c))}>
                Accept
              </Button>
              {canAcceptSureOnly(c, threshold) && (
                <Button
                  size="sm"
                  variant="secondary"
                  className="h-6 text-[11px]"
                  disabled={busy}
                  title="Accept it with the unsure nodes left unplaced, for you to place"
                  onClick={() => void run(() => acceptChange(c, true))}
                >
                  Sure nodes only
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                className="h-6 text-[11px] text-white hover:bg-white/10 hover:text-white"
                disabled={busy}
                onClick={() => useAiChangeStore.getState().reject(c.id)}
              >
                Reject
              </Button>
            </div>
          </div>
        );
      })}
      <div className={`flex flex-wrap items-center gap-1 ${proposals.length > 0 ? "border-t border-white/15 pt-1" : ""}`}>
        <span className="px-1 text-white/70" data-testid="ai-instance-left">
          {left} left
        </span>
        {next && (
          <Button
            size="sm"
            variant="ghost"
            className="h-6 text-[11px] text-white hover:bg-white/10 hover:text-white"
            onClick={() => goToChange(next)}
            data-testid="ai-instance-next"
          >
            Next: frame {next.frameIdx} ›
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto h-6 text-[11px] text-white hover:bg-white/10 hover:text-white"
          title="All AI suggested changes"
          onClick={() => useAiChangeStore.getState().setOpen(true)}
        >
          All
        </Button>
      </div>
    </div>
  );
}
