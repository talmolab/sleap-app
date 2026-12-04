/**
 * Preferences ▸ Files & export ▸ Video path fixes: the folder swaps SLEAP
 * learned when you located a moved video (`appStore.videoPrefixSwaps`, see
 * `lib/videoPrefixSwaps.ts`), newest first. Each can be forgotten, or all at
 * once. A fix is only ever used when the remapped file exists, so forgetting
 * one just means SLEAP asks you to locate those videos again.
 */

import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAppStore } from "@/stores/appStore";
import { confirmDialog } from "@/stores/confirmStore";
import { toast } from "@/lib/notify";
import type { VideoPrefixSwap } from "@/lib/videoPrefixSwaps";

/** How a swap's old prefix reads: `""` stands for paths saved relative to the project. */
export function prefixText(prefix: string): string {
  return prefix === "" ? "(relative to the project)" : prefix;
}

export async function clearAllVideoPathFixes(): Promise<boolean> {
  const n = useAppStore.getState().videoPrefixSwaps.length;
  if (n === 0) return false;
  const ok = await confirmDialog({
    title: "Forget Video Path Fixes",
    message:
      `Forget ${n} video path fix${n === 1 ? "" : "es"}? ` +
      "Projects whose videos moved will ask you to locate them again. Your projects and videos are not changed.",
    confirmLabel: "Forget all",
    destructive: true,
  });
  if (ok) useAppStore.getState().clearVideoPrefixSwaps();
  return ok;
}

function forgetOne(swap: VideoPrefixSwap) {
  useAppStore.getState().removeVideoPrefixSwap(swap);
  toast("Video path fix forgotten", {
    action: { label: "Undo", onClick: () => useAppStore.getState().addVideoPrefixSwap(swap) },
  });
}

export function VideoPathFixes() {
  const swaps = useAppStore((s) => s.videoPrefixSwaps);

  if (swaps.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        None yet. SLEAP learns one when you locate a video that moved.
      </p>
    );
  }

  return (
    <div className="space-y-2">
      <ul className="divide-y divide-border/60 rounded-md border border-border/60" aria-label="Video path fixes">
        {swaps.map((s) => (
          <li key={`${s.oldPrefix}\u0000${s.newPrefix}`} className="flex items-center gap-2 px-2 py-1.5 text-xs">
            <span className="min-w-0 flex-1 truncate font-mono" title={`${prefixText(s.oldPrefix)} → ${s.newPrefix}`}>
              <span className="text-muted-foreground">{prefixText(s.oldPrefix)}</span>
              {" → "}
              <span className="text-foreground">{s.newPrefix || "(project folder)"}</span>
            </span>
            <Button
              size="icon"
              variant="ghost"
              className="h-6 w-6 shrink-0 text-muted-foreground"
              aria-label={`Forget ${prefixText(s.oldPrefix)} → ${s.newPrefix}`}
              title="Forget this fix"
              onClick={() => forgetOne(s)}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </li>
        ))}
      </ul>
      <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => void clearAllVideoPathFixes()}>
        Forget all…
      </Button>
    </div>
  );
}
