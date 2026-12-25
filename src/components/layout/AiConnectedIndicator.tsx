/**
 * Status-bar badge in the window that answers AI agents (robot icon + "Cursor"),
 * with a menu to see them, disconnect one, set up another, or turn AI access
 * off. Shown whenever AI access is on (so moving it to a window shows there at
 * once); hidden while it's off, so people who never use AI agents never see it.
 *
 * Only one SLEAP window answers AI agents. Every other window shows a muted
 * badge that says so, with a button to move AI agents to that window.
 */
import { useEffect, useState } from "react";
import { Bot } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { activeClients, ownsConnector, useAiConnectorStore } from "@/stores/aiConnectorStore";
import { toast } from "@/lib/notify";

/** How often the badge re-checks who is still active. */
const TICK_MS = 30_000;
/** How often a window re-checks which window answers AI agents. */
const OWNER_POLL_MS = 5_000;

export function AiConnectedIndicator() {
  const activity = useAiConnectorStore((s) => s.activity);
  const status = useAiConnectorStore((s) => s.status);
  const windowLabel = useAiConnectorStore((s) => s.windowLabel);
  const clients = useAiConnectorStore((s) => s.clients);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(t);
  }, []);
  // Another window can take AI agents over (or give them back): re-read who answers.
  useEffect(() => {
    const t = setInterval(() => {
      const st = useAiConnectorStore.getState();
      if (st.enabled) void st.refresh();
    }, OWNER_POLL_MS);
    return () => clearInterval(t);
  }, []);

  if (!ownsConnector({ status, windowLabel })) {
    return status?.running ? <OtherWindowBadge ownerAlive={!!status.owner_alive} /> : null;
  }
  const active = activeClients(activity, now).filter((c) => clients[c.name]?.decision !== "denied");
  const names = active.map((c) => c.label);
  const summary = names.length === 0 ? "AI agents" : names.length === 1 ? names[0] : `${names.length} agents`;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex h-4 items-center gap-1 rounded-sm border border-emerald-600/60 px-1.5 text-[10px] text-emerald-500 hover:bg-accent"
          data-testid="ai-connected"
          title={names.length ? `Connected: ${names.join(", ")}` : "AI agents can use this window; none has yet"}
        >
          <Bot className="h-3 w-3" aria-label="AI agent" />
          {summary}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="w-64 p-3 text-xs">
        <p className="mb-1 font-medium">Connected AI agents</p>
        {active.length === 0 ? (
          <p className="mb-2 text-muted-foreground">None yet. AI agents you set up reach SLEAP through this window.</p>
        ) : (
          <ul className="mb-2 space-y-1 text-muted-foreground">
            {active.map((c) => (
              <li key={c.name} className="flex items-center gap-1.5" data-testid={`ai-connected-app-${c.name}`}>
                <span className="min-w-0 flex-1 truncate" title={c.name}>
                  {c.label}
                  {clients[c.name]?.decision !== "allowed" && " (not allowed yet)"}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-5 px-1.5 text-[10px]"
                  title={`${c.label} must ask you again before it can use SLEAP`}
                  data-testid={`ai-disconnect-${c.name}`}
                  onClick={() => {
                    useAiConnectorStore.getState().revoke(c.name);
                    toast.info(`Disconnected ${c.label}. It asks you again the next time it uses SLEAP.`);
                  }}
                >
                  Disconnect
                </Button>
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" variant="outline" className="h-6 text-[11px]" onClick={() => useAiConnectorStore.getState().setConnectOpen(true)}>
            {active.length ? "Connect another…" : "Connect an AI agent…"}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-6 text-[11px]"
            data-testid="ai-disconnect-all"
            onClick={() => void useAiConnectorStore.getState().setEnabled(false)}
          >
            Disconnect all
          </Button>
        </div>
        <p className="mt-2 text-[10px] text-muted-foreground">
          Disconnect all turns off &quot;Allow AI agents to control SLEAP&quot;.
        </p>
      </PopoverContent>
    </Popover>
  );
}

/** In a window that doesn't answer AI agents: say where they are, offer to move them here. */
function OtherWindowBadge({ ownerAlive }: { ownerAlive: boolean }) {
  const busy = useAiConnectorStore((s) => s.busy);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex h-4 items-center gap-1 rounded-sm border border-border px-1.5 text-[10px] text-muted-foreground hover:bg-accent"
          data-testid="ai-other-window"
          title={ownerAlive ? "AI agents are using another SLEAP window" : "AI agents aren't using any SLEAP window"}
        >
          <Bot className="h-3 w-3" aria-label="AI agent" />
          {ownerAlive ? "Other window" : "No window"}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="w-64 p-3 text-xs">
        <p className="mb-2 text-muted-foreground">
          {ownerAlive
            ? "AI agents see and control another SLEAP window, not this one."
            : "The SLEAP window AI agents used was closed."}
        </p>
        <Button
          size="sm"
          className="h-6 text-[11px]"
          disabled={busy}
          data-testid="ai-use-this-window"
          onClick={() => void useAiConnectorStore.getState().setEnabled(true)}
        >
          Use this window
        </Button>
      </PopoverContent>
    </Popover>
  );
}
