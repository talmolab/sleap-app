/**
 * Status-bar badge while AI apps are connected to SLEAP ("AI: Cursor"), with
 * a menu to see them, set up another, or turn AI access off. Hidden while
 * nothing is connected, so people who never use AI apps never see it.
 */
import { useEffect, useState } from "react";
import { Bot } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { activeClients, ownsConnector, useAiConnectorStore } from "@/stores/aiConnectorStore";

/** How often the badge re-checks who is still active. */
const TICK_MS = 30_000;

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

  if (!ownsConnector({ status, windowLabel })) return null;
  const active = activeClients(activity, now).filter((c) => clients[c.name]?.decision !== "denied");
  if (active.length === 0) return null;
  const names = active.map((c) => c.label);
  const summary = names.length === 1 ? names[0] : `${names.length} apps`;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex h-4 items-center gap-1 rounded-sm border border-emerald-600/60 px-1.5 text-[10px] text-emerald-500 hover:bg-accent"
          data-testid="ai-connected"
          title={`Connected: ${names.join(", ")}`}
        >
          <Bot className="h-3 w-3" />
          AI: {summary}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="w-64 p-3 text-xs">
        <p className="mb-1 font-medium">Connected AI apps</p>
        <ul className="mb-2 space-y-0.5 text-muted-foreground">
          {active.map((c) => (
            <li key={c.name}>
              {c.label}
              {clients[c.name]?.decision !== "allowed" && " (waiting for your OK)"}
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" variant="outline" className="h-6 text-[11px]" onClick={() => useAiConnectorStore.getState().setConnectOpen(true)}>
            Connect another…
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
          Disconnect all turns off &quot;Allow AI apps to control SLEAP&quot;.
        </p>
      </PopoverContent>
    </Popover>
  );
}
