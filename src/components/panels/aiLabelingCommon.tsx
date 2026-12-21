/**
 * Pieces the AI labeling panel's modes share: copying a connector prompt to
 * paste into an AI app's chat, the connection line, and "<AI app> is
 * working…" while it is making requests.
 */
import { useEffect, useState, type ReactNode } from "react";
import { Copy, Loader2, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { toast } from "@/lib/notify";
import { findPrompt } from "@/automation/prompts";
import { activeClients, useAiConnectorStore } from "@/stores/aiConnectorStore";
import { openPreferences } from "@/stores/preferencesStore";
import { useAppStore } from "@/stores/appStore";
import { FRAMES_TO_GENERATE, generateFramesToLabel } from "@/lib/aiReview";

/** Copy a connector prompt's instructions, to paste into any AI app's chat. */
export async function copyPrompt(name: string): Promise<void> {
  const p = findPrompt(name);
  if (!p) return;
  try {
    await navigator.clipboard.writeText(p.text({}));
    toast.success("Prompt copied", { description: "Paste it into your AI app's chat." });
  } catch {
    toast.error("Couldn't copy the prompt");
  }
}

export function CopyPrompt({ name, children, primary }: { name: string; children: ReactNode; primary?: boolean }) {
  return (
    <Button variant={primary ? "default" : "subtle"} size="xs" className="gap-1" onClick={() => void copyPrompt(name)}>
      <Copy className="h-3 w-3" aria-hidden />
      {children}
    </Button>
  );
}

export function Connection() {
  const enabled = useAiConnectorStore((s) => s.enabled);
  const activity = useAiConnectorStore((s) => s.activity);
  const app = activeClients(activity)[0];
  return (
    <div className="flex items-center gap-1.5 border-b border-border/60 px-2.5 py-2 text-xs" data-testid="ai-connection">
      <span className={cn("h-2 w-2 shrink-0 rounded-full", app ? "bg-emerald-500" : "bg-muted-foreground/40")} aria-hidden />
      <span className={cn(!app && "text-muted-foreground")}>{app ? `${app.label} connected` : enabled ? "No AI app connected" : "AI apps are off"}</span>
      {!app && (
        <Button
          variant="ghost"
          size="xs"
          className="ml-auto h-6 px-1.5"
          onClick={() =>
            enabled ? useAiConnectorStore.getState().setConnectOpen(true) : openPreferences({ id: "privacy.aiConnector" })
          }
        >
          Set up
        </Button>
      )}
    </div>
  );
}

/** How long after its last request an AI app counts as still working. */
const WORKING_MS = 45_000;

/** The AI app that made a request in the last WORKING_MS, re-checked every few seconds; null if none. */
export function useWorkingApp(): string | null {
  const activity = useAiConnectorStore((s) => s.activity);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 3000);
    return () => clearInterval(t);
  }, []);
  const latest = Object.values(activity).sort((a, b) => b.lastSeen - a.lastSeen)[0];
  return latest && now - latest.lastSeen < WORKING_MS ? latest.label : null;
}

export function Working({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-1.5 text-sky-400" data-testid="ai-working">
      <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
      {label} is working…
    </div>
  );
}

export function Banner({ testId, title, children }: { testId: string; title: string; children: ReactNode }) {
  return (
    <div className="m-2.5 space-y-1.5 rounded border border-amber-500/40 bg-amber-500/10 p-2 text-xs" data-testid={testId}>
      <div className="flex items-center gap-1.5 font-medium">
        <TriangleAlert className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden />
        {title}
      </div>
      {children}
    </div>
  );
}

/** No unlabeled suggested frames: generate some, or pick them in Suggestions. */
export function FramesBanner() {
  const labels = useAppStore((s) => s.labels);
  const [busy, setBusy] = useState(false);
  const videos = labels?.videos.length ?? 0;
  const generate = async () => {
    setBusy(true);
    try {
      const n = await generateFramesToLabel();
      if (n > 0) toast.success(`Added ${n} frame${n === 1 ? "" : "s"} to Suggestions`);
      else toast.info("No new frames to add");
    } catch (e) {
      toast.error("Couldn't generate frames", { description: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Banner testId="ai-banner-frames" title="No frames to label">
      <p className="text-muted-foreground">
        The AI app labels the frames in Suggestions{labels?.suggestions.length ? ", and every one is labeled already" : ""}. Generate{" "}
        {FRAMES_TO_GENERATE} frames spread evenly {videos > 1 ? `over your ${videos} videos` : "over the video"}, or pick them yourself.
      </p>
      <div className="flex flex-wrap gap-1">
        <Button size="xs" disabled={busy} onClick={() => void generate()} data-testid="ai-generate-frames">
          {busy && <Loader2 className="h-3 w-3 animate-spin" />}
          Generate {FRAMES_TO_GENERATE} frames
        </Button>
        <Button variant="subtle" size="xs" onClick={() => useAppStore.getState().openPanel("suggestions")}>
          Open Suggestions
        </Button>
      </div>
    </Banner>
  );
}
