/**
 * "AI suggested changes": the new instances, track fixes, deletions and frames
 * to label AI apps proposed. Each shows who proposed it, why, and what it will
 * do; Go to shows it, Accept applies it as one undo step, Reject drops it.
 */
import { useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { selfNamed } from "@/automation/clients";
import { changeNow, changeState, useAiChangeStore, type AiChange } from "@/stores/aiChangeStore";
import { useAppStore } from "@/stores/appStore";
import { toast } from "@/lib/notify";

const KIND_LABEL: Record<AiChange["kind"], string> = {
  instance: "New instance",
  track_fix: "Track fix",
  delete: "Delete",
  frames_to_label: "Frames to label",
};

/** Show the change's first frame. */
function goTo(c: AiChange): void {
  const app = useAppStore.getState();
  const { video } = c;
  if (!app.labels?.videos.includes(video)) return;
  if (app.video !== video) app.setVideo(video);
  useAppStore.getState().setFrameIdx(c.frameIdx);
}

export function AiChangesDialog() {
  const open = useAiChangeStore((s) => s.open);
  const changes = useAiChangeStore((s) => s.changes);
  // An edit can make a change outdated.
  useAppStore((s) => s.editSeq);
  const [busy, setBusy] = useState<string | null>(null);
  const setOpen = useAiChangeStore((s) => s.setOpen);
  const list = [...changes].reverse();

  const accept = async (c: AiChange) => {
    setBusy(c.id);
    try {
      await useAiChangeStore.getState().accept(c.id);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-lg" data-testid="ai-changes">
        <DialogHeader>
          <DialogTitle>AI suggested changes</DialogTitle>
          <DialogDescription>Nothing changes until you accept. Each accepted change is one Undo step.</DialogDescription>
        </DialogHeader>
        {list.length === 0 && <p className="text-xs text-muted-foreground">No suggestions yet.</p>}
        <div className="max-h-[60vh] space-y-2 overflow-y-auto">
          {list.map((c) => {
            const st = changeState(c);
            const now = changeNow(c);
            return (
              <div key={c.id} className="rounded border border-border p-2 text-xs" data-testid="ai-change">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{KIND_LABEL[c.kind]}</span>
                  <span className="text-muted-foreground">
                    by {selfNamed(c.client)} · {now.videoIdx === null ? "removed video" : `video ${now.videoIdx}`} frame {c.frameIdx}
                  </span>
                  <span className={`ml-auto ${st === "pending" ? "text-sky-400" : st === "outdated" ? "text-amber-500" : "text-muted-foreground"}`}>
                    {st}
                  </span>
                </div>
                <p className="mt-1">{c.reason}</p>
                <ul className="mt-1 list-disc pl-4 text-[11px] text-muted-foreground">
                  {now.summary.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
                <div className="mt-1.5 flex gap-1.5">
                  <Button size="sm" variant="outline" className="h-6 text-[11px]" onClick={() => goTo(c)}>
                    Go to
                  </Button>
                  {st === "pending" && (
                    <>
                      <Button size="sm" className="h-6 text-[11px]" disabled={busy !== null} onClick={() => void accept(c)}>
                        Accept
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-6 text-[11px]"
                        disabled={busy !== null}
                        onClick={() => useAiChangeStore.getState().reject(c.id)}
                      >
                        Reject
                      </Button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}

// "<AI app> suggested N changes" toast, once an AI app pauses.
const TOAST_DELAY_MS = 1500;
let timer: ReturnType<typeof setTimeout> | null = null;

useAiChangeStore.subscribe((s, prev) => {
  if (typeof window === "undefined" || s.changes.length <= prev.changes.length) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    const st = useAiChangeStore.getState();
    if (st.open) return;
    const pending = st.changes.filter((c) => changeState(c) === "pending");
    if (pending.length === 0) return;
    const who = new Set(pending.map((c) => selfNamed(c.client)));
    toast.info(`${who.size === 1 ? [...who][0] : "AI apps"} suggested ${pending.length} change${pending.length === 1 ? "" : "s"}`, {
      id: "ai-changes",
      description: "Nothing changes until you accept them.",
      duration: 15_000,
      action: { label: "Review", onClick: () => useAiChangeStore.getState().setOpen(true) },
    });
  }, TOAST_DELAY_MS);
});
