/**
 * Environment panel section: whether AI apps may control SLEAP (switched in
 * Preferences ▸ Privacy & integrations), the "Connect an AI app" and "Copy
 * prompt" buttons, what AI apps may do, and the AI apps the user allowed or
 * denied (revocable). Desktop only.
 *
 * Laid out on the panel's shared label column (environmentLayout.tsx), so it
 * lines up with the sections above it, with the permission levels side by side
 * rather than one per row.
 *
 * Preferences ▸ Privacy & integrations has the switch and one row per level;
 * its "AI apps" row draws `AiAppsManager` (connect, review, allowed apps), the
 * same controls as here. A level changed here goes through its Preferences
 * setting (`privacy.aiLevel.*`, `applySetting`), so it asks first the same way.
 */
import { useEffect, useState } from "react";
import { Check, Copy, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { activeClients, ownsConnector, useAiConnectorStore } from "@/stores/aiConnectorStore";
import { findSetting, openPreferences, usePreferencesStore } from "@/stores/preferencesStore";
import { useProposalStore } from "@/stores/proposalStore";
import { useAppStore } from "@/stores/appStore";
import { openAiSuggestions, undecidedCount } from "@/lib/proposalReview";
import { enabledLevels, LEVELS } from "@/automation/levels";
import { changeState, useAiChangeStore } from "@/stores/aiChangeStore";
import { connectPrompt } from "@/lib/aiAppSetup";
import { getDocsUrl, useDocsUrl } from "@/lib/docsUrl";
import { MIN_SLEAP_CONNECT_VERSION } from "@/lib/workerCommand";
import { toast } from "@/lib/notify";
import { cn } from "@/lib/utils";
import { Detail, ExternalLinkButton, Field, Hint, Section } from "./environmentLayout";

/** How often the panel re-reads the endpoint's state while shown. */
const REFRESH_MS = 5000;

/** The guide's "AI apps" section, for the running build's docs channel. */
export function aiAppsDocsUrl(docsBaseUrl: string): string {
  const base = docsBaseUrl.endsWith("/") ? docsBaseUrl : `${docsBaseUrl}/`;
  return `${base}installation/#ai-apps`;
}

const BTN = "h-5 gap-1 px-1.5 text-[10px] has-[>svg]:px-1.5";

/** Re-read the endpoint's state while shown. */
function useConnectorRefresh() {
  useEffect(() => {
    const refresh = () => void useAiConnectorStore.getState().refresh();
    refresh();
    const t = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(t);
  }, []);
}

export function AiConnectorSection() {
  const enabled = useAiConnectorStore((s) => s.enabled);
  const status = useAiConnectorStore((s) => s.status);
  const busy = useAiConnectorStore((s) => s.busy);
  const docsUrl = useDocsUrl();
  useConnectorRefresh();

  const on = !!status?.running || (enabled && busy);

  return (
    <Section
      title="AI apps"
      testId="ai-connector"
      aside={
        <>
          {busy && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />}
          {/* The panel's own Preferences button opens Updates & environment;
              AI access lives on another page, so this section links there. */}
          <button
            type="button"
            className="shrink-0 text-[10px] text-muted-foreground transition-colors hover:text-foreground"
            title="Allow AI apps to control SLEAP, and what they may do: Preferences ▸ Privacy & integrations"
            data-testid="ai-preferences"
            onClick={() => openPreferences({ id: "privacy.aiConnector" })}
          >
            Preferences
          </button>
          <ExternalLinkButton
            url={aiAppsDocsUrl(docsUrl)}
            title="AI apps guide: connecting an app, permission levels and approvals"
          >
            Docs
          </ExternalLinkButton>
        </>
      }
    >
      {/* The switch itself is in Preferences ▸ Privacy & integrations (one
          place to change it, with its consequence spelled out); this shows
          its state and keeps the connection controls that follow from it. */}
      <Field label="Access" align={enabled ? "center" : "start"}>
        <div className="flex min-w-0 items-center gap-1.5" data-testid="ai-connector-state">
          <span className="font-medium">{on ? "On" : "Off"}</span>
          <Hint label="About AI apps">{AI_ACCESS_ABOUT}</Hint>
        </div>
        {/* Only while the setting is off: after PORT_IN_USE it is on but not
            running, and "Turn on" would send the user to a switch that's
            already on (the error and "Use a new port" below are the way out). */}
        {!enabled && (
          <div className="text-[10px] text-muted-foreground">
            <button
              type="button"
              className="text-primary underline-offset-2 hover:underline disabled:opacity-50"
              disabled={busy}
              onClick={() => openPreferences({ id: "privacy.aiConnector" })}
            >
              Turn on in Preferences
            </button>{" "}
            to connect an AI app.
          </div>
        )}
      </Field>

      <ConnectionControls />
      <LevelSwitches />
      <AiAppList />
      <ReviewButtons />
    </Section>
  );
}

/**
 * Preferences ▸ Privacy & integrations ▸ AI apps: the Environment section's
 * controls other than the switch and the levels (Preferences has rows of its
 * own for those): connecting an app, reviewing, and the apps you answered.
 */
export function AiAppsManager() {
  useConnectorRefresh();
  return (
    <div data-testid="ai-apps-manager">
      <ConnectionControls />
      <AiAppList />
      <ReviewButtons />
    </div>
  );
}

/** Errors, moving AI apps to this window, "Connect an AI app…" and "Copy prompt to connect". */
function ConnectionControls() {
  const enabled = useAiConnectorStore((s) => s.enabled);
  const status = useAiConnectorStore((s) => s.status);
  const windowLabel = useAiConnectorStore((s) => s.windowLabel);
  const busy = useAiConnectorStore((s) => s.busy);
  const error = useAiConnectorStore((s) => s.error);
  const portInUse = useAiConnectorStore((s) => s.portInUse);
  const setEnabled = useAiConnectorStore((s) => s.setEnabled);
  const mine = ownsConnector({ status, windowLabel });
  const elsewhere = !!status?.running && !mine;
  return (
    <>
      {(error || portInUse || status?.error) && (
        <Field>
          {error && (
            <p className="text-[10px] text-red-400" data-testid="ai-connector-error">
              {error}
            </p>
          )}
          {status?.error && <p className="text-[10px] text-red-400">{status.error}</p>}
          {portInUse && (
            <Button
              size="sm"
              variant="outline"
              className={`mt-1 ${BTN}`}
              disabled={busy}
              onClick={() => void setEnabled(true, { newPort: true })}
            >
              Use a new port
            </Button>
          )}
        </Field>
      )}

      {elsewhere && (
        <Field align="start">
          <div className="space-y-1" data-testid="ai-connector-elsewhere">
            <Detail>
              {status!.owner_alive
                ? "AI apps are connected through another SLEAP window."
                : "The SLEAP window AI apps were connected through was closed."}
            </Detail>
            <Button
              size="sm"
              variant="outline"
              className={BTN}
              disabled={busy}
              onClick={() => void setEnabled(true)}
            >
              Connect AI apps to this window
            </Button>
          </div>
        </Field>
      )}

      {/* The full width rather than the value column: the two buttons don't
          fit side by side in the value column at the panel's ~320px.
          Copy prompt shows even while access is off, greyed with the reason,
          so a new user finds it before turning access on. It doesn't turn
          access on itself: that is a consent setting Preferences asks about. */}
      <div className="py-[3px]">
        <div className="flex flex-wrap gap-1">
          {mine && (
            <Button
              size="sm"
              className={BTN}
              data-testid="ai-connect-app"
              onClick={() => useAiConnectorStore.getState().setConnectOpen(true)}
            >
              Connect an AI app…
            </Button>
          )}
          <CopyPromptButton
            shimPath={status?.running ? (status.shim_path ?? null) : null}
            blocked={
              !enabled
                ? "Turn on AI access first (Preferences ▸ Privacy & integrations)"
                : !status?.running
                  ? busy
                    ? "AI access is starting…"
                    : "AI access is on but isn't running: see the message above"
                  : null
            }
          />
        </div>
        {mine && status?.shim_error && (
          <p className="mt-0.5 text-[10px] text-red-400">{status.shim_error}</p>
        )}
      </div>

    </>
  );
}

/**
 * Copies {@link connectPrompt}: paste it into any AI app and it sets SLEAP up
 * itself (or says where). Needs the helper's path, which exists once access
 * is on. Unavailable, it stays visible and greyed with `blocked` (or the
 * helper error) as its title: aria-disabled rather than `disabled`, because a
 * disabled button gets no hover, so its title, the only explanation, never shows.
 */
function CopyPromptButton({
  shimPath,
  blocked,
}: {
  shimPath: string | null;
  /** Why it can't copy yet, or null. */
  blocked: string | null;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  const ready = !blocked && !!shimPath;
  return (
    <Button
      size="sm"
      variant="outline"
      data-testid="ai-copy-prompt"
      aria-disabled={!ready}
      className={cn(BTN, !ready && "cursor-not-allowed opacity-50 hover:bg-background hover:text-foreground dark:hover:bg-input/30")}
      title={
        ready
          ? "Copy a message to paste into your AI app (Claude, Codex, Cursor, …): it tells the app how to connect to SLEAP"
          : (blocked ?? "SLEAP couldn't set up its AI helper, so there is nothing to connect to yet")
      }
      onClick={async () => {
        if (!ready || !shimPath) return;
        const text = connectPrompt({
          shimPath,
          docsUrl: getDocsUrl(),
          minSleapConnect: MIN_SLEAP_CONNECT_VERSION,
        });
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          toast.success("Prompt copied. Paste it into your AI app.");
        } catch (e) {
          toast.error(`Couldn't copy the prompt: ${e instanceof Error ? e.message : String(e)}`);
        }
      }}
    >
      {copied ? <Check className="size-3 text-green-500" /> : <Copy className="size-3" />}
      Copy prompt to connect
    </Button>
  );
}

/** What turning AI access on means, behind an info icon. */
export const AI_ACCESS_ABOUT =
  "AI apps on this computer (Claude Desktop, Cursor, VS Code, Codex, …) can look at your project and suggest fixes. " +
  "Each app asks you once before it can do anything. Nothing changes until you accept a suggestion, unless you turn on Edit or Run jobs below. " +
  "Turned on and off in Preferences ▸ Privacy & integrations.";

/** The setting behind each level's checkbox (Preferences ▸ Privacy & integrations). */
export const aiLevelSetting = (level: string) => `privacy.aiLevel.${level}`;

interface PendingChange {
  id: string;
  value: unknown;
  message: string;
}

/**
 * Change a setting the way its Preferences row does: when its definition asks
 * first (Edit, Run jobs), hold the change until the user confirms.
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
        <Button size="sm" className={BTN} onClick={onConfirm}>
          Turn on
        </Button>
        <Button size="sm" variant="outline" className={BTN} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** What AI apps may do: one checkbox per permission level, side by side. */
function LevelSwitches() {
  const saved = useAiConnectorStore((s) => s.levels);
  const change = useSettingChange();
  const on = enabledLevels(saved);
  return (
    <Field label="May" align="start">
      <div data-testid="ai-levels">
        <div className="grid grid-cols-2 gap-x-2 gap-y-1">
          {LEVELS.filter((l) => l.ready).map((l) => (
            <label key={l.id} className="flex min-w-0 cursor-pointer items-center gap-1.5 text-[11px]">
              <Checkbox
                className="h-3.5 w-3.5"
                checked={on.has(l.id)}
                disabled={l.locked}
                onCheckedChange={(v) => void change.request(aiLevelSetting(l.id), v === true)}
                aria-label={l.label}
              />
              <span className="truncate">{l.label}</span>
              <Hint label={`About ${l.label}`}>{l.description}</Hint>
            </label>
          ))}
        </div>
        {change.pending && (
          <ConfirmChange pending={change.pending} onConfirm={() => void change.confirm()} onCancel={change.cancel} />
        )}
        <Detail>Takes effect in a new chat in your AI app.</Detail>
      </div>
    </Field>
  );
}

/** "Review AI corrections" / "Review AI changes", side by side, while there are any. */
function ReviewButtons() {
  const proposals = useProposalStore((s) => s.proposals);
  const changes = useAiChangeStore((s) => s.changes);
  // An edit can make a suggestion outdated (no longer to decide).
  useAppStore((s) => s.editSeq);
  const corrections = proposals.filter((p) => p.kind === "correct");
  if (corrections.length === 0 && changes.length === 0) return null;
  const nCorrections = undecidedCount(corrections);
  const nChanges = changes.filter((c) => changeState(c) === "pending").length;
  return (
    <Field label="Review" align="start">
      <div className="flex flex-wrap gap-1">
        {corrections.length > 0 && (
          <Button
            size="sm"
            variant="outline"
            className={BTN}
            onClick={() => openAiSuggestions()}
            data-testid="ai-review-suggestions"
          >
            Review AI corrections{nCorrections > 0 ? ` (${nCorrections} to decide)` : ""}
          </Button>
        )}
        {changes.length > 0 && (
          <Button
            size="sm"
            variant="outline"
            className={BTN}
            onClick={() => useAiChangeStore.getState().setOpen(true)}
            data-testid="ai-review-changes"
          >
            Review AI changes{nChanges > 0 ? ` (${nChanges} to decide)` : ""}
          </Button>
        )}
      </div>
    </Field>
  );
}

/** The AI apps the user decided on, one line each, with Revoke / Forget. */
function AiAppList() {
  const clients = useAiConnectorStore((s) => s.clients);
  const activity = useAiConnectorStore((s) => s.activity);
  const list = Object.values(clients).sort((a, b) => a.label.localeCompare(b.label));
  if (list.length === 0) return null;
  const active = new Set(activeClients(activity).map((c) => c.name));
  return (
    <Field label="Apps" align="start">
      <div data-testid="ai-app-list">
        {list.map((c) => (
          <div key={c.name} className="flex items-center gap-1.5 text-[11px]">
            <span className="min-w-0 flex-1 truncate" title={c.name}>
              {c.label}
              {active.has(c.name) && (
                <span className="ml-1 text-[10px] text-emerald-500" title="Connected">
                  ●
                </span>
              )}
            </span>
            <span
              className={
                c.decision === "allowed"
                  ? "text-[10px] text-muted-foreground"
                  : "text-[10px] text-amber-500"
              }
            >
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
    </Field>
  );
}
