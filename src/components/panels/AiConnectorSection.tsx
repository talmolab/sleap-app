/**
 * Environment panel section: whether AI apps may control SLEAP (switched in
 * Preferences ▸ Privacy & integrations), the "Connect an AI app" button, and
 * the AI apps the user allowed or denied (revocable).
 * Desktop only.
 */
import { useEffect, type ReactNode } from "react";
import { Info, Loader2 } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { activeClients, ownsConnector, useAiConnectorStore } from "@/stores/aiConnectorStore";
import { openPreferences } from "@/stores/preferencesStore";
import { useProposalStore } from "@/stores/proposalStore";
import { useAppStore } from "@/stores/appStore";
import { openAiSuggestions, undecidedCount } from "@/lib/proposalReview";
import { enabledLevels, LEVELS } from "@/automation/levels";
import { changeState, useAiChangeStore } from "@/stores/aiChangeStore";

/** How often the panel re-reads the endpoint's state while shown. */
const REFRESH_MS = 5000;

export function AiConnectorSection() {
  const enabled = useAiConnectorStore((s) => s.enabled);
  const status = useAiConnectorStore((s) => s.status);
  const windowLabel = useAiConnectorStore((s) => s.windowLabel);
  const busy = useAiConnectorStore((s) => s.busy);
  const error = useAiConnectorStore((s) => s.error);
  const portInUse = useAiConnectorStore((s) => s.portInUse);
  const setEnabled = useAiConnectorStore((s) => s.setEnabled);

  useEffect(() => {
    const refresh = () => void useAiConnectorStore.getState().refresh();
    refresh();
    const t = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(t);
  }, []);

  const mine = ownsConnector({ status, windowLabel });
  const elsewhere = !!status?.running && !mine;

  return (
    <section data-testid="ai-connector">
      <div className="mb-1 flex items-center gap-2">
        <h4 className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">AI apps</h4>
        {busy && <Loader2 className="ml-auto h-3 w-3 animate-spin text-muted-foreground" />}
      </div>
      {/* The switch itself is in Preferences ▸ Privacy & integrations (one
          place to change it, with its consequence spelled out); this shows
          its state and keeps the connection controls that follow from it. */}
      <div className="flex items-center gap-2 text-xs" data-testid="ai-connector-state">
        <span>
          Allow AI apps to control SLEAP:{" "}
          <span className="font-medium">{status?.running || (enabled && busy) ? "On" : "Off"}</span>
        </span>
        <AboutAiApps />
        <button
          type="button"
          className="ml-auto shrink-0 text-[10px] text-primary underline-offset-2 hover:underline disabled:opacity-50"
          disabled={busy}
          onClick={() => openPreferences({ id: "privacy.aiConnector" })}
        >
          Change in Preferences
        </button>
      </div>

      {error && (
        <p className="mt-1 text-[10px] text-red-400" data-testid="ai-connector-error">
          {error}
        </p>
      )}
      {portInUse && (
        <Button
          size="sm"
          variant="outline"
          className="mt-1 h-6 text-[11px]"
          disabled={busy}
          onClick={() => void setEnabled(true, { newPort: true })}
        >
          Use a new port
        </Button>
      )}
      {status?.error && <p className="mt-1 text-[10px] text-red-400">{status.error}</p>}

      {elsewhere && (
        <div className="mt-2 space-y-1 text-[10px] text-muted-foreground" data-testid="ai-connector-elsewhere">
          <p>
            {status!.owner_alive
              ? "AI apps are connected through another SLEAP window."
              : "The SLEAP window AI apps were connected through was closed."}
          </p>
          <Button
            size="sm"
            variant="outline"
            className="h-6 text-[11px]"
            disabled={busy}
            onClick={() => void setEnabled(true)}
          >
            Connect AI apps to this window
          </Button>
        </div>
      )}

      {mine && (
        <div className="mt-2 space-y-1">
          <Button
            size="sm"
            className="h-6 text-[11px]"
            data-testid="ai-connect-app"
            onClick={() => useAiConnectorStore.getState().setConnectOpen(true)}
          >
            Connect an AI app…
          </Button>
          {status?.shim_error && <p className="text-[10px] text-red-400">{status.shim_error}</p>}
        </div>
      )}

      <LevelSwitches />
      <ReviewSuggestionsButton />
      <ReviewChangesButton />
      <AiAppList />
    </section>
  );
}

/** What turning AI access on means, behind an info icon. */
export const AI_ACCESS_ABOUT =
  "AI apps on this computer (Claude Desktop, Cursor, VS Code, Codex, …) can look at your project and suggest fixes. " +
  "Each app asks you once before it can do anything. Nothing changes until you accept a suggestion, unless you turn on Edit or Run jobs below.";

function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Info className="h-3 w-3 shrink-0 cursor-help text-muted-foreground" aria-label={label} />
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-64 text-left">
          {children}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function AboutAiApps() {
  return <InfoTip label="About AI apps">{AI_ACCESS_ABOUT}</InfoTip>;
}

/** What AI apps may do: one checkbox per permission level. */
function LevelSwitches() {
  const saved = useAiConnectorStore((s) => s.levels);
  const setLevel = useAiConnectorStore((s) => s.setLevel);
  const on = enabledLevels(saved);
  return (
    <div className="mt-2 space-y-1" data-testid="ai-levels">
      <p className="text-[10px] text-muted-foreground">AI apps may:</p>
      {LEVELS.filter((l) => l.ready).map((l) => (
        <label key={l.id} className="flex cursor-pointer items-center gap-2 text-[11px]">
          <Checkbox
            checked={on.has(l.id)}
            disabled={l.locked}
            onCheckedChange={(v) => setLevel(l.id, v === true)}
            aria-label={l.label}
          />
          <span>{l.label}</span>
          <InfoTip label={`About ${l.label}`}>{l.description}</InfoTip>
        </label>
      ))}
      <p className="text-[10px] text-muted-foreground">
        After changing these, start a new chat in your AI app so it sees the change.
      </p>
    </div>
  );
}

/** Opens "AI suggested changes" (new instances, track fixes, …), while there are any. */
function ReviewChangesButton() {
  const changes = useAiChangeStore((s) => s.changes);
  useAppStore((s) => s.editSeq);
  if (changes.length === 0) return null;
  const n = changes.filter((c) => changeState(c) === "pending").length;
  return (
    <Button
      size="sm"
      variant="outline"
      className="mt-2 h-6 text-[11px]"
      onClick={() => useAiChangeStore.getState().setOpen(true)}
      data-testid="ai-review-changes"
    >
      Review AI changes{n > 0 ? ` (${n} to decide)` : ""}
    </Button>
  );
}

/** The AI apps the user decided on, with Allow / Revoke. */
function AiAppList() {
  const clients = useAiConnectorStore((s) => s.clients);
  const activity = useAiConnectorStore((s) => s.activity);
  const list = Object.values(clients).sort((a, b) => a.label.localeCompare(b.label));
  if (list.length === 0) return null;
  const active = new Set(activeClients(activity).map((c) => c.name));
  return (
    <div className="mt-2 space-y-1" data-testid="ai-app-list">
      <p className="text-[10px] text-muted-foreground">AI apps you answered:</p>
      {list.map((c) => (
        <div key={c.name} className="flex items-center gap-1.5 text-[11px]">
          <span className="min-w-0 flex-1 truncate" title={c.name}>
            {c.label}
            {active.has(c.name) && <span className="ml-1 text-emerald-500">● connected</span>}
          </span>
          <span className={c.decision === "allowed" ? "text-muted-foreground" : "text-amber-500"}>
            {c.decision === "allowed" ? "allowed" : "not allowed"}
          </span>
          <Button
            size="sm"
            variant="ghost"
            className="h-5 px-1.5 text-[10px]"
            title={c.decision === "allowed" ? `${c.label} must ask again before its next use` : `Let ${c.label} ask again`}
            onClick={() => useAiConnectorStore.getState().revoke(c.name)}
          >
            {c.decision === "allowed" ? "Revoke" : "Forget"}
          </Button>
        </div>
      ))}
    </div>
  );
}

/** Opens Compare Models' Review disagreements window on AI-corrected predictions, while there are any. */
function ReviewSuggestionsButton() {
  const proposals = useProposalStore((s) => s.proposals);
  // An edit can make a suggestion outdated (no longer to decide).
  useAppStore((s) => s.editSeq);
  const corrections = proposals.filter((p) => p.kind === "correct");
  if (corrections.length === 0) return null;
  const n = undecidedCount(corrections);
  return (
    <Button
      size="sm"
      variant="outline"
      className="mt-2 h-6 text-[11px]"
      onClick={() => openAiSuggestions()}
      data-testid="ai-review-suggestions"
    >
      Review AI corrections{n > 0 ? ` (${n} to decide)` : ""}
    </Button>
  );
}
