/**
 * AI apps: whether they may control SLEAP, what they may do (levels), the
 * "Connect an AI app" button and the apps the user allowed or denied.
 *
 * The same controls are in two places, the Environment panel's AI apps
 * section (`AiConnectorSection`) and Preferences ▸ Privacy & integrations
 * (its setting rows plus `AiAppsManager`). The switch and the levels change
 * through the same setting definitions (`privacy.aiConnector`,
 * `privacy.aiLevel.*`) and `applySetting` either way, with the same "asks
 * first" wording, so the two places can't disagree.
 * Desktop only.
 */
import { useEffect, useState, type ReactNode } from "react";
import { Info, Loader2 } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { activeClients, ownsConnector, useAiConnectorStore } from "@/stores/aiConnectorStore";
import { findSetting, usePreferencesStore } from "@/stores/preferencesStore";
import { useProposalStore } from "@/stores/proposalStore";
import { useAppStore } from "@/stores/appStore";
import { openAiSuggestions, undecidedCount } from "@/lib/proposalReview";
import { enabledLevels, LEVELS } from "@/automation/levels";
import { changeState, useAiChangeStore } from "@/stores/aiChangeStore";

/** How often the panel re-reads the endpoint's state while shown. */
const REFRESH_MS = 5000;

/** The setting behind the main switch, and behind each level's checkbox. */
export const AI_CONNECTOR_SETTING = "privacy.aiConnector";
export const aiLevelSetting = (level: string) => `privacy.aiLevel.${level}`;

interface PendingChange {
  id: string;
  value: unknown;
  message: string;
}

/**
 * Change a setting the way its Preferences row does: when its definition
 * asks first, hold the change until the user confirms.
 */
function useSettingChange() {
  const [pending, setPending] = useState<PendingChange | null>(null);
  const request = async (id: string, value: unknown) => {
    const def = await findSetting(id);
    const message = def?.confirm?.(value, def.get?.());
    if (message) {
      setPending({ id, value, message });
      return;
    }
    setPending(null);
    await usePreferencesStore.getState().applySetting(id, value);
  };
  const confirm = async () => {
    if (!pending) return;
    setPending(null);
    await usePreferencesStore.getState().applySetting(pending.id, pending.value);
  };
  return { pending, request, confirm, cancel: () => setPending(null) };
}

function ConfirmChange({
  pending,
  onConfirm,
  onCancel,
}: {
  pending: PendingChange;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div
      className="mt-1 space-y-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-[10px]"
      data-testid="ai-confirm-change"
    >
      <p className="text-foreground">{pending.message}</p>
      <div className="flex gap-1.5">
        <Button size="sm" className="h-6 text-[11px]" onClick={onConfirm}>
          Turn on
        </Button>
        <Button size="sm" variant="outline" className="h-6 text-[11px]" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** The Environment panel's AI apps section: the switch, the levels, and `AiAppsManager`. */
export function AiConnectorSection() {
  const enabled = useAiConnectorStore((s) => s.enabled);
  const busy = useAiConnectorStore((s) => s.busy);
  const change = useSettingChange();

  return (
    <section data-testid="ai-connector">
      <div className="mb-1 flex items-center gap-2">
        <h4 className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">AI apps</h4>
        {busy && <Loader2 className="ml-auto h-3 w-3 animate-spin text-muted-foreground" />}
      </div>
      <label className="flex items-center gap-2 text-xs" data-testid="ai-connector-state">
        <span>Allow AI apps to control SLEAP</span>
        <AboutAiApps />
        <Switch
          className="ml-auto"
          checked={enabled}
          disabled={busy}
          aria-label="Allow AI apps to control SLEAP"
          data-testid="ai-connector-switch"
          onCheckedChange={(v) => void change.request(AI_CONNECTOR_SETTING, v)}
        />
      </label>
      {change.pending?.id === AI_CONNECTOR_SETTING && (
        <ConfirmChange
          pending={change.pending}
          onConfirm={() => void change.confirm()}
          onCancel={change.cancel}
        />
      )}
      {enabled && (
        <LevelSwitches
          pending={change.pending?.id === AI_CONNECTOR_SETTING ? null : change.pending}
          onRequest={(id, v) => void change.request(id, v)}
          onConfirm={() => void change.confirm()}
          onCancel={change.cancel}
        />
      )}
      <AiAppsManager />
    </section>
  );
}

/**
 * Everything about AI apps that isn't a single on/off value: errors, the
 * "Connect an AI app" button, moving AI apps to this window, the review
 * buttons and the apps the user answered. Shown in the Environment panel and,
 * as a row of its own, in Preferences ▸ Privacy & integrations.
 */
export function AiAppsManager() {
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
    <div data-testid="ai-apps-manager">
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

      <ReviewSuggestionsButton />
      <ReviewChangesButton />
      <AiAppList />
    </div>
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
function LevelSwitches({
  pending,
  onRequest,
  onConfirm,
  onCancel,
}: {
  pending: PendingChange | null;
  onRequest: (id: string, value: boolean) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const saved = useAiConnectorStore((s) => s.levels);
  const on = enabledLevels(saved);
  return (
    <div className="mt-2 space-y-1" data-testid="ai-levels">
      <p className="text-[10px] text-muted-foreground">AI apps may:</p>
      {LEVELS.filter((l) => l.ready).map((l) => (
        <div key={l.id}>
          <label className="flex cursor-pointer items-center gap-2 text-[11px]">
            <Checkbox
              checked={on.has(l.id)}
              disabled={l.locked}
              onCheckedChange={(v) => onRequest(aiLevelSetting(l.id), v === true)}
              aria-label={l.label}
            />
            <span>{l.label}</span>
            <InfoTip label={`About ${l.label}`}>{l.description}</InfoTip>
          </label>
          {pending?.id === aiLevelSetting(l.id) && (
            <ConfirmChange pending={pending} onConfirm={onConfirm} onCancel={onCancel} />
          )}
        </div>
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
