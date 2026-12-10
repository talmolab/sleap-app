/**
 * 'An app identifying itself as "Cursor" wants to use SLEAP': the one-time
 * approval an AI app needs the first time it uses a SLEAP tool (while "Allow AI
 * apps to control SLEAP" is on). The answer is remembered per app and can be
 * changed in the Environment panel's AI apps section.
 * Dismissing the dialog leaves the app undecided (it asks again next time).
 */
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useAiConnectorStore } from "@/stores/aiConnectorStore";
import { identifiedAs } from "@/automation/clients";
import { enabledLevels, LEVELS } from "@/automation/levels";
import { toast } from "@/lib/notify";

export function AiApprovalDialog() {
  const next = useAiConnectorStore((s) => s.pending[0] ?? null);
  const enabled = useAiConnectorStore((s) => s.enabled);
  const decide = useAiConnectorStore((s) => s.decide);
  const saved = useAiConnectorStore((s) => s.levels);
  const onSet = enabledLevels(saved);
  const on = LEVELS.filter((l) => l.ready && onSet.has(l.id));
  const allow = (name: string, label: string) => {
    decide(name, true);
    toast.success(`${label} can now use SLEAP. Switch back to ${label}: it carries on with what you asked.`);
  };
  const deny = (name: string, label: string) => {
    decide(name, false);
    toast.info(`${label} can't use SLEAP. To change that, go to the Environment panel ▸ AI apps.`);
  };
  const dismiss = () =>
    useAiConnectorStore.setState((s) => ({ pending: s.pending.filter((p) => p.name !== next?.name) }));

  return (
    <Dialog open={enabled && next !== null} onOpenChange={(o) => !o && dismiss()}>
      <DialogContent className="sm:max-w-md" data-testid="ai-approval">
        <DialogHeader>
          <DialogTitle>{identifiedAs(next?.label)} wants to use SLEAP</DialogTitle>
          <DialogDescription>
            SLEAP can&apos;t check that name. Allow it only if you just asked that app to use SLEAP.
          </DialogDescription>
        </DialogHeader>
        {next && (
          <div className="space-y-3 text-sm">
            <p className="text-muted-foreground">If you allow it, it can:</p>
            <ul className="list-disc space-y-1 pl-5 text-muted-foreground" data-testid="ai-approval-levels">
              {on.map((l) => (
                <li key={l.id}>
                  <span className="text-foreground">{l.label}:</span> {l.description}
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">
              These are the levels turned on now, and they apply to every AI app you allow. It can&apos;t delete
              files or change settings, and SLEAP asks you before it saves or runs a job. SLEAP remembers your answer;
              you can change it in the Environment panel ▸ AI apps, and the levels in Preferences ▸ Privacy &amp; integrations.
              {next.name !== next.label && <span className="block">App id: {next.name}</span>}
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" data-ai-approval="deny" onClick={() => deny(next.name, next.label)}>
                Don&apos;t allow
              </Button>
              <Button size="sm" data-ai-approval="allow" onClick={() => allow(next.name, next.label)}>
                Allow
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
