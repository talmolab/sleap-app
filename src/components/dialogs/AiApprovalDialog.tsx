/**
 * "Cursor wants to use SLEAP": the one-time approval an AI app needs the first
 * time it connects (while "Allow AI apps to control SLEAP" is on). The answer
 * is remembered per app and can be changed in Environment ▸ AI apps.
 * Dismissing the dialog leaves the app undecided (it asks again next time).
 */
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useAiConnectorStore } from "@/stores/aiConnectorStore";

export function AiApprovalDialog() {
  const next = useAiConnectorStore((s) => s.pending[0] ?? null);
  const enabled = useAiConnectorStore((s) => s.enabled);
  const decide = useAiConnectorStore((s) => s.decide);
  const dismiss = () =>
    useAiConnectorStore.setState((s) => ({ pending: s.pending.filter((p) => p.name !== next?.name) }));

  return (
    <Dialog open={enabled && next !== null} onOpenChange={(o) => !o && dismiss()}>
      <DialogContent className="sm:max-w-md" data-testid="ai-approval">
        <DialogHeader>
          <DialogTitle>{next?.label} wants to use SLEAP</DialogTitle>
          <DialogDescription>An AI app on this computer asked to connect to SLEAP.</DialogDescription>
        </DialogHeader>
        {next && (
          <div className="space-y-3 text-sm">
            <p className="text-muted-foreground">If you allow it, {next.label} can:</p>
            <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
              <li>look at the project you have open (videos, labels, predictions, Label QC);</li>
              <li>suggest changes, which you accept or reject in SLEAP.</li>
            </ul>
            <p className="text-xs text-muted-foreground">
              It can&apos;t save, delete files or change settings. SLEAP remembers your answer; you can change it in
              Environment ▸ AI apps.
              {next.name !== next.label && <span className="block">App id: {next.name}</span>}
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" data-ai-approval="deny" onClick={() => decide(next.name, false)}>
                Don&apos;t allow
              </Button>
              <Button size="sm" data-ai-approval="allow" onClick={() => decide(next.name, true)}>
                Allow
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
