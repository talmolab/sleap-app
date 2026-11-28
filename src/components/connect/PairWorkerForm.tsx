import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  ExternalLink,
  Loader2,
  RefreshCw,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useDocsUrl } from "@/lib/docsUrl";
import { openExternal } from "@/lib/openExternal";
import { cn } from "@/lib/utils";
import { decodePairCode, isPairCode } from "@/lib/protocolV1/pairCode";
import {
  DEFAULT_INVITE_TTL_SECS,
  startPairInviteSession,
  type PairInviteSession,
} from "@/lib/protocolV1/pairInvite";
import {
  NOT_A_CODE,
  planPairing,
  probeLocalWorker,
  type PairingCodeInfo,
  type PairingPlan,
} from "@/lib/protocolV1/pairingPlan";
import { irohTransportAvailable, parseTicketIroh } from "@/lib/protocolV1/transport";
import { DEFAULT_SLEAP_NN_CHANNEL } from "@/lib/sleapNnVersion";
import { buildWorkerUvxCommand, type WorkerChannel } from "@/lib/workerCommand";
import { resolveDeviceName, useConnectStore } from "@/stores/connectStore";
import { useEnvironmentStore } from "@/stores/environmentStore";

/** Default one-liner (without `--pair`) to start a sleap-connect worker via uvx. */
export const WORKER_UVX_COMMAND = buildWorkerUvxCommand({
  channel: DEFAULT_SLEAP_NN_CHANNEL,
});

/** Resolve the Remote Compute guide URL for the running app's docs channel. */
export function remoteComputeDocsUrl(docsBaseUrl: string): string {
  const base = docsBaseUrl.endsWith("/") ? docsBaseUrl : `${docsBaseUrl}/`;
  return `${base}guides/remote-compute/`;
}

function formatRemainingMins(expiresAt: number, nowSecs: number): string {
  const mins = Math.max(0, Math.ceil((expiresAt - nowSecs) / 60));
  return `${mins}m`;
}

export interface WorkerQuickStartProps {
  className?: string;
  /**
   * When true, binds an ephemeral `sleap2` invite session and embeds
   * `--pair sleap2...` in the copyable `uvx` command for zero-copy-back pairing.
   * Defaults to false for static read-only quick-start cards.
   */
  enableInvite?: boolean;
  /** Called right after an automatic `sleap2` invite completes pairing. */
  onPaired?: () => void;
}

/**
 * Copyable single cross-platform `uvx` command card with Pre-release (0.4) /
 * Stable (0.3) channel selection, explicit data-folder note, Docs link, and
 * optional live `sleap2` zero-copy-back pairing listener.
 */
export function WorkerQuickStart({
  className,
  enableInvite = false,
  onPaired,
}: WorkerQuickStartProps) {
  const docsUrl = useDocsUrl();
  const envChannel = useEnvironmentStore((s) => s.sleapNnChannel);
  const completePairInvite = useConnectStore((s) => s.completePairInvite);

  const [channel, setChannel] = useState<WorkerChannel>(envChannel ?? DEFAULT_SLEAP_NN_CHANNEL);
  const [copied, setCopied] = useState(false);
  const [session, setSession] = useState<PairInviteSession | null>(null);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [localPollingArmed, setLocalPollingArmed] = useState(false);
  const [nowSecs, setNowSecs] = useState(() => Math.floor(Date.now() / 1000));
  const [inviteNonce, setInviteNonce] = useState(0);

  const onPairedRef = useRef(onPaired);
  onPairedRef.current = onPaired;
  const completeRef = useRef(completePairInvite);
  completeRef.current = completePairInvite;

  const irohAvailable = irohTransportAvailable();

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (!enableInvite) {
      setSession(null);
      setSessionLoading(false);
      setSessionExpired(false);
      setLocalPollingArmed(false);
      return;
    }
    let cancelled = false;
    let activeSession: PairInviteSession | null = null;
    setSessionLoading(true);
    setSessionExpired(false);
    setLocalPollingArmed(false);

    void startPairInviteSession({
      ttlSecs: DEFAULT_INVITE_TTL_SECS,
      getDeviceName: resolveDeviceName,
      onPaired: (worker) => {
        if (cancelled) return;
        void completeRef.current(worker).then(() => {
          onPairedRef.current?.();
        });
      },
      onExpired: () => {
        if (!cancelled) setSessionExpired(true);
      },
    })
      .then((created) => {
        if (cancelled) {
          void created.cancel();
          return;
        }
        activeSession = created;
        setSession(created);
        setSessionLoading(false);
        // On desktop, also listen locally right away (no browser LNA prompt).
        if (irohAvailable) {
          created.armLocalPolling();
          setLocalPollingArmed(true);
        }
      })
      .catch(() => {
        if (!cancelled) setSessionLoading(false);
      });

    return () => {
      cancelled = true;
      if (activeSession) void activeSession.cancel();
    };
  }, [enableInvite, inviteNonce, irohAvailable]);

  // Update remaining-minutes counter once a minute while waiting.
  useEffect(() => {
    if (!session || sessionExpired) return;
    setNowSecs(Math.floor(Date.now() / 1000));
    const timer = setInterval(() => setNowSecs(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(timer);
  }, [session, sessionExpired]);

  const command = buildWorkerUvxCommand({
    channel,
    pairInvite: enableInvite && !sessionExpired ? (session?.inviteCode ?? null) : null,
  });

  const docsHref = remoteComputeDocsUrl(docsUrl);

  const armPollingIfNeeded = useCallback(() => {
    if (session && !sessionExpired && !localPollingArmed) {
      session.armLocalPolling();
      setLocalPollingArmed(true);
    }
  }, [session, sessionExpired, localPollingArmed]);

  const handleCopy = async () => {
    armPollingIfNeeded();
    if (!navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
    } catch {
      // Clipboard unavailable (e.g., restricted context) — select-all still lets the user copy manually.
    }
  };

  return (
    <div
      data-testid="worker-quick-start"
      className={cn(
        "bg-zinc-800/50 border border-border rounded-md p-2.5 space-y-2 text-left",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">
          {enableInvite ? "Add a worker" : "Run a worker"}
        </span>
        <a
          href={docsHref}
          target="_blank"
          rel="noopener noreferrer"
          title="Open Remote Compute documentation"
          onClick={(e) => {
            e.preventDefault();
            void openExternal(docsHref);
          }}
          className="inline-flex items-center gap-1 text-[10px] text-primary hover:underline shrink-0"
        >
          <BookOpen className="h-3 w-3" />
          Docs
          <ExternalLink className="h-2.5 w-2.5" />
        </a>
      </div>

      {/* Channel selector: Pre-release (0.4 / SLP 3.0) vs Stable (0.3) */}
      <div className="flex items-center gap-1" role="group" aria-label="Worker version channel">
        {(
          [
            { key: "prerelease", label: "Pre-release (0.4)" },
            { key: "stable", label: "Stable (0.3)" },
          ] as const
        ).map((opt) => (
          <button
            key={opt.key}
            type="button"
            aria-pressed={channel === opt.key}
            onClick={() => setChannel(opt.key)}
            className={cn(
              "px-2 py-0.5 rounded-full text-[10px] border transition-colors",
              channel === opt.key
                ? "bg-primary/15 border-primary text-foreground font-medium"
                : "border-border text-muted-foreground hover:text-foreground",
            )}
          >
            {opt.label}
          </button>
        ))}
      </div>

      <p className="text-[10px] text-muted-foreground leading-relaxed">
        <span className="text-foreground/90 font-medium">Run in your data folder</span>{" "}
        (with <code className="bg-black/30 px-1 py-0.5 rounded font-mono">uv</code> installed) —
        paired devices can browse it and its subfolders:
      </p>

      <div className="flex items-start gap-1">
        <code
          data-testid="worker-uvx-command"
          onClick={armPollingIfNeeded}
          className="min-w-0 flex-1 select-all break-all rounded bg-black/30 px-1.5 py-1 font-mono text-[10px] leading-snug text-foreground/90"
        >
          {command}
        </code>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="h-6 w-6 shrink-0"
          title={copied ? "Copied" : "Copy command"}
          aria-label={copied ? "Copied" : "Copy worker command"}
          onClick={() => void handleCopy()}
        >
          {copied ? (
            <Check className="h-3 w-3 text-green-500" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
        </Button>
      </div>

      {enableInvite && (
        <div className="space-y-1">
          <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
            {sessionLoading ? (
              <>
                <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                <span>Preparing pairing code…</span>
              </>
            ) : sessionExpired ? (
              <>
                <AlertTriangle className="h-3 w-3 text-amber-400 shrink-0" />
                <span className="text-amber-400">Pairing code expired.</span>
                <button
                  type="button"
                  onClick={() => setInviteNonce((n) => n + 1)}
                  className="ml-auto inline-flex items-center gap-0.5 text-primary hover:underline"
                >
                  <RefreshCw className="h-2.5 w-2.5" />
                  Refresh
                </button>
              </>
            ) : session ? (
              <>
                <Loader2
                  className={cn(
                    "h-3 w-3 shrink-0",
                    session.hasIroh || localPollingArmed ? "animate-spin text-primary" : "",
                  )}
                />
                <span>
                  {session.hasIroh || localPollingArmed
                    ? `Waiting for worker… (${formatRemainingMins(session.expiresAt, nowSecs)})`
                    : `Copy command to start listening (${formatRemainingMins(session.expiresAt, nowSecs)})`}
                </span>
                <button
                  type="button"
                  title="Generate a fresh pairing code"
                  onClick={() => setInviteNonce((n) => n + 1)}
                  className="ml-auto inline-flex items-center gap-0.5 text-muted-foreground hover:text-foreground"
                >
                  <RefreshCw className="h-2.5 w-2.5" />
                  Refresh
                </button>
              </>
            ) : null}
          </div>
          {!irohAvailable && (
            <p className="text-[10px] text-muted-foreground/80 leading-snug">
              Browser pairs with this computer or an SSH tunnel (
              <code className="font-mono">127.0.0.1:9631</code>). For remote GPUs across networks,
              use the desktop app.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * What pasted text says about reaching the worker — a one-line pairing code
 * or a legacy JSON ticket — or null if it's neither. Never throws on partial
 * input (an in-progress paste, a mistyped code); validating the ticket for
 * real is `pairWithTicket`'s job once Pair is clicked.
 */
async function readCodeInfo(text: string): Promise<PairingCodeInfo | null> {
  const trimmed = text.trim();
  if (isPairCode(trimmed)) {
    try {
      const t = await decodePairCode(trimmed);
      return { nodeId: t.node_id, expiresAt: t.expires_at, addrs: t.addrs, hasRelay: !!t.iroh };
    } catch {
      return null;
    }
  }
  try {
    const t = JSON.parse(trimmed) as {
      node_id?: string;
      addrs?: string[];
      expires_at?: number;
      iroh?: unknown;
    };
    return {
      nodeId: typeof t.node_id === "string" ? t.node_id : undefined,
      expiresAt: t.expires_at,
      addrs: t.addrs ?? [],
      hasRelay: !!parseTicketIroh(t.iroh)?.relayUrl,
    };
  } catch {
    return null;
  }
}

function PlanLine({ plan }: { plan: PairingPlan }) {
  const [Icon, color, text] =
    plan.kind === "ready"
      ? [CheckCircle2, "text-green-400", plan.detail]
      : plan.kind === "needs-address"
        ? [AlertTriangle, "text-amber-400", plan.reason]
        : [XCircle, "text-red-400", plan.message];
  return (
    <p className={`flex items-start gap-1.5 text-[10px] ${color}`}>
      <Icon className="mt-px h-3 w-3 shrink-0" />
      <span>{text}</span>
    </p>
  );
}

export interface PairWorkerFormProps {
  /** Called right after a successful pair (ticket + address cleared already). */
  onPaired?: () => void;
  /** Called when Cancel is clicked. */
  onCancel?: () => void;
  /** Whether to show the Cancel button — hidden when this is the only way forward (no workers paired yet). */
  showCancel: boolean;
  /** Start with the manual `sleap1` paste section expanded (e.g. when re-pairing an existing worker). */
  defaultPasteOpen?: boolean;
  /** Hide the primary `sleap2` invite card (e.g. when re-pairing with a `sleap1` code). */
  pasteOnly?: boolean;
}

/**
 * Unified worker pairing UI, shared by the Connect panel and the Connect
 * window's worker list.
 *
 * - Primary: copyable single `uvx` command with embedded `--pair sleap2...`
 *   invite code that pairs automatically with zero copy-back.
 * - Secondary (collapsible): paste a `sleap1...` code (or legacy JSON ticket),
 *   with whitespace/wrap tolerance and same-machine browser loopback probing.
 */
export function PairWorkerForm({
  onPaired,
  onCancel,
  showCancel,
  defaultPasteOpen = false,
  pasteOnly = false,
}: PairWorkerFormProps) {
  const pairWithTicket = useConnectStore((s) => s.pairWithTicket);

  const [pasteOpen, setPasteOpen] = useState(pasteOnly || defaultPasteOpen);
  const [ticketText, setTicketText] = useState("");
  const [addrText, setAddrText] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [pairing, setPairing] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  // undefined = nothing pasted yet; null = pasted text isn't a code.
  const [codeInfo, setCodeInfo] = useState<PairingCodeInfo | null | undefined>(undefined);
  const [probingLocal, setProbingLocal] = useState(false);
  const [localProbeUrl, setLocalProbeUrl] = useState<string | null>(null);

  const irohAvailable = irohTransportAvailable();

  // Async (a pairing code's checksum check needs Web Crypto) — recomputed
  // on every keystroke, so a stale in-flight check for a since-edited value
  // must never overwrite a newer one.
  useEffect(() => {
    if (!ticketText.trim()) {
      setCodeInfo(undefined);
      setLocalProbeUrl(null);
      setProbingLocal(false);
      return;
    }
    let cancelled = false;
    void readCodeInfo(ticketText).then((info) => {
      if (!cancelled) setCodeInfo(info);
    });
    return () => {
      cancelled = true;
    };
  }, [ticketText]);

  // Same-machine browser auto-probe: when in the browser and a `sleap1` code
  // carries only a relay (no LAN addrs), probe `ws://127.0.0.1:9631` and
  // match `hello.node_id` so local workers pair with zero friction.
  useEffect(() => {
    setLocalProbeUrl(null);
    if (
      irohAvailable ||
      !codeInfo ||
      codeInfo.addrs.length > 0 ||
      !codeInfo.hasRelay ||
      !codeInfo.nodeId ||
      addrText.trim().length > 0
    ) {
      setProbingLocal(false);
      return;
    }
    let cancelled = false;
    setProbingLocal(true);
    void probeLocalWorker(codeInfo.nodeId).then((url) => {
      if (!cancelled) {
        setLocalProbeUrl(url);
        setProbingLocal(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [irohAvailable, codeInfo, addrText]);

  const plan: PairingPlan | null =
    codeInfo === undefined
      ? null
      : codeInfo === null
        ? { kind: "error", message: NOT_A_CODE }
        : planPairing(codeInfo, { irohAvailable, addrOverride: addrText, localProbeUrl });
  const showAddress = advancedOpen || (plan?.kind === "needs-address" && !probingLocal);

  const handlePair = async () => {
    if (plan?.kind !== "ready") return;
    setPairing(true);
    setPairError(null);
    try {
      const resolvedAddr = addrText.trim() || plan.resolvedAddr || undefined;
      await pairWithTicket(ticketText.trim(), resolvedAddr, {
        transport: plan.transport,
      });
      setTicketText("");
      setAddrText("");
      setAdvancedOpen(false);
      onPaired?.();
    } catch (err) {
      setPairError(err instanceof Error ? err.message : "Failed to pair with worker");
    } finally {
      setPairing(false);
    }
  };

  return (
    <div className="space-y-2">
      {!pasteOnly && <WorkerQuickStart enableInvite onPaired={onPaired} />}

      <div className="bg-zinc-800/50 border border-border rounded-md p-2.5 space-y-2">
        {!pasteOnly ? (
          <button
            type="button"
            className="flex w-full items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
            onClick={() => setPasteOpen((o) => !o)}
          >
            <ChevronRight
              className={`h-3 w-3 transition-transform ${pasteOpen ? "rotate-90" : ""}`}
            />
            Paste a <code className="font-mono text-[10px]">sleap1</code> code instead
          </button>
        ) : (
          <h3 className="text-xs font-medium">Pair with a worker</h3>
        )}

        {pasteOpen && (
          <div className="space-y-2 pt-0.5">
            <p className="text-[10px] text-muted-foreground leading-relaxed">
              Paste the code{" "}
              <code className="bg-black/30 px-1 py-0.5 rounded text-[10px] font-mono">
                sleap-connect serve
              </code>{" "}
              printed on the worker, or get a new one there with{" "}
              <code className="bg-black/30 px-1 py-0.5 rounded text-[10px] font-mono">
                sleap-connect pair
              </code>
              .
            </p>
            <textarea
              rows={2}
              spellCheck={false}
              value={ticketText}
              onChange={(e) => setTicketText(e.target.value)}
              placeholder="sleap1…"
              aria-label="Pairing code"
              className="w-full resize-none rounded-md border border-border bg-zinc-900 px-2 py-1.5 text-xs font-mono break-all focus:outline-none focus:ring-1 focus:ring-ring"
            />
            {probingLocal && (
              <p className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                Checking for this worker on this computer…
              </p>
            )}
            {!probingLocal && plan && <PlanLine plan={plan} />}
            {plan?.kind !== "needs-address" && (
              <button
                type="button"
                className="flex items-center gap-0.5 text-[10px] text-muted-foreground hover:text-foreground"
                onClick={() => setAdvancedOpen((o) => !o)}
              >
                <ChevronRight
                  className={`h-3 w-3 transition-transform ${showAddress ? "rotate-90" : ""}`}
                />
                Advanced: connect by address
              </button>
            )}
            {showAddress && (
              <div className="space-y-1">
                <label className="text-[10px] text-muted-foreground" htmlFor="pair-worker-address">
                  {irohAvailable
                    ? "Worker address (e.g. localhost or Tailscale IP)"
                    : "Worker address (this computer or SSH tunnel)"}
                </label>
                <input
                  id="pair-worker-address"
                  type="text"
                  value={addrText}
                  onChange={(e) => setAddrText(e.target.value)}
                  placeholder={irohAvailable ? "ws://192.168.1.42:9631" : "ws://127.0.0.1:9631"}
                  className="w-full h-7 px-2 text-xs bg-zinc-900 border border-border rounded-md font-mono"
                />
              </div>
            )}
            {pairError && <p className="text-[10px] text-red-400">{pairError}</p>}
            <div className="flex gap-1.5">
              <Button
                size="sm"
                className="flex-1 h-7 text-xs"
                disabled={pairing || probingLocal || plan?.kind !== "ready"}
                onClick={handlePair}
              >
                {pairing ? <Loader2 className="h-3 w-3 mr-1.5 animate-spin" /> : null}
                {pairing ? "Pairing…" : "Pair"}
              </Button>
              {showCancel && (
                <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={onCancel}>
                  Cancel
                </Button>
              )}
            </div>
          </div>
        )}

        {!pasteOpen && showCancel && (
          <div className="flex justify-end">
            <Button size="sm" variant="ghost" className="h-6 text-[11px]" onClick={onCancel}>
              Cancel
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
