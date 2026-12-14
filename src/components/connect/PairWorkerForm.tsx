import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  ExternalLink,
  Laptop,
  Loader2,
  RefreshCw,
  Server,
  ShieldCheck,
  Terminal,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useDocsUrl } from "@/lib/docsUrl";
import { openExternal } from "@/lib/openExternal";
import { cn } from "@/lib/utils";
import { decodePairCode, isPairCode, PairCodeError } from "@/lib/protocolV1/pairCode";
import {
  NOT_A_CODE,
  planPairing,
  probeLocalWorker,
  type PairingCodeInfo,
  type PairingPlan,
} from "@/lib/protocolV1/pairingPlan";
import {
  CodesClient,
  getCodesUrl,
  isShortCode,
  MSG_SHORT_CODES_OFF,
  parseShortCode,
  ShortCodeError,
} from "@/lib/protocolV1/shortCode";
import { irohTransportAvailable, parseTicketIroh } from "@/lib/protocolV1/transport";
import {
  buildSshTunnelCommand,
  buildWorkerUvxCommand,
} from "@/lib/workerCommand";
import { useConnectStore } from "@/stores/connectStore";
import { useShortCodeOffer } from "./useShortCodeOffer";

/** Default one-liner (without `--pair`) to start a local-only sleap-connect worker via uvx. */
export const WORKER_UVX_COMMAND = buildWorkerUvxCommand({
  mode: "local",
});

/** Resolve the Remote Compute guide URL for the running app's docs channel. */
export function remoteComputeDocsUrl(docsBaseUrl: string): string {
  const base = docsBaseUrl.endsWith("/") ? docsBaseUrl : `${docsBaseUrl}/`;
  return `${base}guides/remote-compute/`;
}

function formatRemainingMins(expiresAt: number, nowSecs: number): string {
  const mins = Math.max(0, Math.ceil((expiresAt - nowSecs) / 60));
  return `${mins} min`;
}

type DesktopSetupMode = "remote" | "local";
type WebSetupMode = "this-computer" | "ssh-tunnel";

export interface WorkerQuickStartProps {
  className?: string;
  /**
   * When true, acquires the shared invite session (SLEAP's pairing code) and
   * embeds `--pair sleap-...` in the copyable `uvx` command for 1-click
   * pairing, with a "Copy code only" button for a worker waiting at its
   * prompt. Defaults to false for static read-only quick-start cards.
   */
  enableInvite?: boolean;
  /** Called right after SLEAP's code completes pairing. */
  onPaired?: () => void;
}

/**
 * Copyable single cross-platform `uvx` command card with:
 * - Desktop: 2-way selector ("Remote machine (anywhere)" emitting `--remote`
 *   without polling localhost vs "This computer / SSH tunnel" emitting
 *   `--local-only` and arming `127.0.0.1:9631` polling ONLY in this mode).
 * - Web: always emits `--local-only` with "This computer" vs "Remote machine
 *   (SSH tunnel)" selector showing the exact copyable `ssh -L` command.
 * - Shared invite session in `connectStore` so `ConnectPanel` and
 *   `ConnectDialog` never bind duplicate iroh listeners.
 * - 1-click pairing approval card (worker name, GPU, transport, short key
 *   fingerprint) before sending `invite.accept`.
 */
export function WorkerQuickStart({
  className,
  enableInvite = false,
  onPaired,
}: WorkerQuickStartProps) {
  const docsUrl = useDocsUrl();

  const inviteSession = useConnectStore((s) => s.inviteSession);
  const inviteLoading = useConnectStore((s) => s.inviteLoading);
  const inviteExpired = useConnectStore((s) => s.inviteExpired);
  const inviteError = useConnectStore((s) => s.inviteError);
  const pendingInviteOffer = useConnectStore((s) => s.pendingInviteOffer);
  const acquireInviteSession = useConnectStore((s) => s.acquireInviteSession);
  const refreshInviteSession = useConnectStore((s) => s.refreshInviteSession);
  const armInviteLocalPolling = useConnectStore((s) => s.armInviteLocalPolling);
  const disarmInviteLocalPolling = useConnectStore((s) => s.disarmInviteLocalPolling);
  const approveInviteOffer = useConnectStore((s) => s.approveInviteOffer);
  const declineInviteOffer = useConnectStore((s) => s.declineInviteOffer);

  const irohAvailable = irohTransportAvailable();

  const [desktopMode, setDesktopMode] = useState<DesktopSetupMode>("remote");
  const [webMode, setWebMode] = useState<WebSetupMode>("this-computer");
  const [copied, setCopied] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedSsh, setCopiedSsh] = useState(false);
  const [approving, setApproving] = useState(false);
  const [nowSecs, setNowSecs] = useState(() => Math.floor(Date.now() / 1000));

  const onPairedRef = useRef(onPaired);
  onPairedRef.current = onPaired;

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (!copiedCode) return;
    const timer = setTimeout(() => setCopiedCode(false), 1500);
    return () => clearTimeout(timer);
  }, [copiedCode]);

  useEffect(() => {
    if (!copiedSsh) return;
    const timer = setTimeout(() => setCopiedSsh(false), 1500);
    return () => clearTimeout(timer);
  }, [copiedSsh]);

  // Acquire a shared ref-counted invite session while mounted with enableInvite.
  useEffect(() => {
    if (!enableInvite) return;
    return acquireInviteSession(() => {
      onPairedRef.current?.();
    });
  }, [enableInvite, acquireInviteSession]);

  // Desktop: arm 127.0.0.1:9631 polling ONLY in "This computer / SSH tunnel" mode;
  // never poll localhost while in "Remote machine (anywhere)" mode!
  useEffect(() => {
    if (!enableInvite || !irohAvailable || !inviteSession || inviteExpired) return;
    if (desktopMode === "local") {
      armInviteLocalPolling();
    } else {
      disarmInviteLocalPolling();
    }
  }, [
    enableInvite,
    irohAvailable,
    desktopMode,
    inviteSession?.inviteCode,
    inviteExpired,
    armInviteLocalPolling,
    disarmInviteLocalPolling,
  ]);

  // Update remaining-minutes counter periodically while waiting.
  useEffect(() => {
    if (!inviteSession || inviteExpired) return;
    setNowSecs(Math.floor(Date.now() / 1000));
    const timer = setInterval(() => setNowSecs(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(timer);
  }, [inviteSession, inviteExpired]);

  const effectiveCommandMode = irohAvailable && desktopMode === "remote" ? "remote" : "local";
  const showSshCommand = (!irohAvailable && webMode === "ssh-tunnel") || (irohAvailable && desktopMode === "local");
  const sshCommand = buildSshTunnelCommand();

  const sleapCode = enableInvite && !inviteExpired ? (inviteSession?.inviteCode ?? null) : null;
  const command = buildWorkerUvxCommand({
    mode: effectiveCommandMode,
    pairInvite: sleapCode,
  });

  const docsHref = remoteComputeDocsUrl(docsUrl);
  const shortOffer = useShortCodeOffer(sleapCode, inviteSession?.expiresAt ?? null);
  const [copiedShort, setCopiedShort] = useState(false);
  useEffect(() => {
    if (!copiedShort) return;
    const timer = setTimeout(() => setCopiedShort(false), 1500);
    return () => clearTimeout(timer);
  }, [copiedShort]);

  const armPollingIfLocalMode = useCallback(() => {
    if (!enableInvite || !inviteSession || inviteExpired) return;
    if (effectiveCommandMode === "local" && !inviteSession.localPollingArmed) {
      armInviteLocalPolling();
    }
  }, [enableInvite, inviteSession, inviteExpired, effectiveCommandMode, armInviteLocalPolling]);

  const handleCopy = async () => {
    armPollingIfLocalMode();
    if (!navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
    } catch {
      // Clipboard unavailable — select-all still lets the user copy manually.
    }
  };

  const handleCopyCode = async () => {
    armPollingIfLocalMode();
    if (!sleapCode || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(sleapCode);
      setCopiedCode(true);
    } catch {
      // Clipboard unavailable.
    }
  };

  const handleCopyShort = async () => {
    armPollingIfLocalMode();
    if (shortOffer.status !== "ready" || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(shortOffer.code);
      setCopiedShort(true);
    } catch {
      // Clipboard unavailable: the code is short enough to type.
    }
  };

  // Once the worker has SLEAP's code it dials back; in "This computer" mode
  // that needs local polling, which otherwise starts on a copy.
  useEffect(() => {
    if (shortOffer.status === "sent") armPollingIfLocalMode();
  }, [shortOffer.status, armPollingIfLocalMode]);

  const handleCopySsh = async () => {
    armPollingIfLocalMode();
    if (!navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(sshCommand);
      setCopiedSsh(true);
    } catch {
      // Clipboard unavailable.
    }
  };

  const handleApprove = async () => {
    setApproving(true);
    try {
      await approveInviteOffer();
    } finally {
      setApproving(false);
    }
  };

  const isListening =
    !!inviteSession &&
    !inviteExpired &&
    (effectiveCommandMode === "remote" ? inviteSession.hasIroh : inviteSession.localPollingArmed);

  // Desktop "Remote machine" mode needs the iroh invite listener: without it
  // the code carries no `app_iroh_id`, so the worker could never dial back.
  // Don't hand out a command that cannot pair.
  const remoteListenerFailed =
    enableInvite &&
    irohAvailable &&
    effectiveCommandMode === "remote" &&
    !!inviteSession &&
    !inviteExpired &&
    !inviteSession.hasIroh;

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
          {enableInvite ? "Add Worker" : "Run a worker"}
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

      {/* 1-Click Pairing Approval Card (replaces silent auto-accept) */}
      {enableInvite && pendingInviteOffer && (
        <div
          data-testid="pairing-approval-card"
          className="rounded-md border border-primary/50 bg-primary/10 p-2.5 space-y-2"
        >
          <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <ShieldCheck className="h-3.5 w-3.5 text-primary shrink-0" />
            <span>Approve pairing request?</span>
          </div>
          <div className="space-y-0.5 text-[10px]">
            <div className="flex items-center gap-1.5">
              <span className="font-medium text-foreground truncate">
                {pendingInviteOffer.workerName}
              </span>
              {pendingInviteOffer.ephemeral && (
                <span className="rounded bg-zinc-700/80 px-1 py-0.25 text-[9px] text-muted-foreground">
                  Ephemeral
                </span>
              )}
              <span className="ml-auto rounded bg-zinc-800 px-1.5 py-0.25 text-[9px] text-muted-foreground border border-border">
                {pendingInviteOffer.transport === "iroh" ? "iroh (remote)" : "local / SSH"}
              </span>
            </div>
            {pendingInviteOffer.gpuSummary && (
              <div className="font-mono text-muted-foreground truncate">
                {pendingInviteOffer.gpuSummary}
              </div>
            )}
            <div className="text-muted-foreground font-mono">
              Key fingerprint: <span className="text-foreground/90">{pendingInviteOffer.fingerprint}</span>
            </div>
          </div>
          <div className="flex items-center gap-1.5 pt-0.5">
            <Button
              type="button"
              size="xs"
              className="flex-1 h-6 text-[11px]"
              disabled={approving}
              onClick={() => void handleApprove()}
            >
              {approving && <Loader2 className="h-3 w-3 mr-1 animate-spin" />}
              Approve
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="h-6 text-[11px]"
              disabled={approving}
              onClick={() => void declineInviteOffer()}
            >
              Decline
            </Button>
          </div>
        </div>
      )}

      {/* Location / exposure selector */}
      {irohAvailable ? (
        <div
          className="flex items-center gap-1"
          role="group"
          aria-label="Worker location"
        >
          {(
            [
              { key: "remote", label: "Remote machine (anywhere)", Icon: Server },
              { key: "local", label: "This computer / SSH tunnel", Icon: Laptop },
            ] as const
          ).map(({ key, label, Icon }) => (
            <button
              key={key}
              type="button"
              aria-pressed={desktopMode === key}
              onClick={() => setDesktopMode(key)}
              className={cn(
                "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] border transition-colors",
                desktopMode === key
                  ? "bg-primary/15 border-primary text-foreground font-medium"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              <Icon className="h-2.5 w-2.5 shrink-0" />
              {label}
            </button>
          ))}
        </div>
      ) : (
        <div
          className="flex items-center gap-1"
          role="group"
          aria-label="Worker location"
        >
          {(
            [
              { key: "this-computer", label: "This computer", Icon: Laptop },
              { key: "ssh-tunnel", label: "Remote machine (SSH tunnel)", Icon: Terminal },
            ] as const
          ).map(({ key, label, Icon }) => (
            <button
              key={key}
              type="button"
              aria-pressed={webMode === key}
              onClick={() => setWebMode(key)}
              className={cn(
                "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] border transition-colors",
                webMode === key
                  ? "bg-primary/15 border-primary text-foreground font-medium"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              <Icon className="h-2.5 w-2.5 shrink-0" />
              {label}
            </button>
          ))}
        </div>
      )}

      {remoteListenerFailed ? (
        <div
          role="alert"
          data-testid="remote-pairing-unavailable"
          className="space-y-1 rounded bg-red-500/10 border border-red-500/30 px-2 py-1.5 text-[10px] text-red-400"
        >
          <div className="flex items-start gap-1.5">
            <AlertTriangle className="h-3 w-3 shrink-0 mt-0.5" />
            <span className="flex-1">
              Couldn&apos;t start remote pairing, so a worker on another machine can&apos;t reach
              this app{inviteError ? ` (${inviteError})` : ""}. Try again, or choose
              &ldquo;This computer / SSH tunnel&rdquo;.
            </span>
          </div>
          <button
            type="button"
            onClick={() => refreshInviteSession()}
            className="inline-flex items-center gap-0.5 text-primary hover:underline"
          >
            <RefreshCw className="h-2.5 w-2.5" />
            Try again
          </button>
        </div>
      ) : (
        <>
      <p className="text-[10px] text-muted-foreground leading-relaxed">
        <span className="text-foreground/90 font-medium">
          {enableInvite ? "Run this on the worker" : "Run in your data folder"}
        </span>{" "}
        {enableInvite ? "in your data folder " : ""}(with{" "}
        <code className="bg-black/30 px-1 py-0.5 rounded font-mono">uv</code> installed) —
        paired devices can browse it and its subfolders:
      </p>

      <div className="flex items-start gap-1">
        <code
          data-testid="worker-uvx-command"
          onClick={armPollingIfLocalMode}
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

      {sleapCode && (
        <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
          <span>Worker already running and asking for a code?</span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="h-5 px-1.5 text-[10px]"
            title="Copy just SLEAP's pairing code, to paste at the worker's prompt"
            onClick={() => void handleCopyCode()}
          >
            {copiedCode ? (
              <Check className="h-2.5 w-2.5 mr-1 text-green-500" />
            ) : (
              <Copy className="h-2.5 w-2.5 mr-1" />
            )}
            {copiedCode ? "Copied" : "Copy code only"}
          </Button>
        </div>
      )}

      {sleapCode && shortOffer.status !== "off" && (
        <div data-testid="sleap-short-code" className="text-[10px] text-muted-foreground space-y-0.5">
          {shortOffer.status === "making" && (
            <p className="flex items-center gap-1.5">
              <Loader2 className="h-3 w-3 animate-spin shrink-0" />
              Making a short code…
            </p>
          )}
          {shortOffer.status === "ready" && (
            <div className="flex items-center gap-1.5">
              <span>Or type this short code there:</span>
              <code className="rounded bg-black/30 px-1.5 py-0.5 font-mono text-[11px] text-foreground select-all">
                {shortOffer.code}
              </code>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-5 w-5 shrink-0"
                title={copiedShort ? "Copied" : "Copy short code"}
                aria-label={copiedShort ? "Copied short code" : "Copy short code"}
                onClick={() => void handleCopyShort()}
              >
                {copiedShort ? (
                  <Check className="h-2.5 w-2.5 text-green-500" />
                ) : (
                  <Copy className="h-2.5 w-2.5" />
                )}
              </Button>
            </div>
          )}
          {shortOffer.status === "sent" && (
            <p className="flex items-center gap-1.5 text-green-400">
              <CheckCircle2 className="h-3 w-3 shrink-0" />
              The worker took the short code and is connecting.
            </p>
          )}
          {shortOffer.status === "error" && (
            <p className="flex items-start gap-1.5 text-amber-400">
              <AlertTriangle className="h-3 w-3 shrink-0 mt-px" />
              <span>{shortOffer.message}</span>
            </p>
          )}
        </div>
      )}

        </>
      )}

      {/* Mode-specific exposure & SSH tunnel guidance */}
      {remoteListenerFailed ? null : effectiveCommandMode === "remote" ? (
        <p className="text-[10px] text-muted-foreground/85 leading-snug">
          Runs in foreground (<code className="font-mono">Ctrl-C</code> to stop), end-to-end
          encrypted (direct P2P or via <code className="font-mono">us.relay.sleap.ai</code> /{" "}
          <code className="font-mono">eu.relay.sleap.ai</code>). Add{" "}
          <code className="font-mono">--background</code> for unattended SSH sessions.
        </p>
      ) : showSshCommand ? (
        <div className="space-y-1">
          <p className="text-[10px] text-muted-foreground leading-snug">
            {irohAvailable
              ? "If the worker is on a remote machine, forward its ports over SSH from your terminal:"
              : "Forward the remote worker's ports over SSH from your local terminal:"}
          </p>
          <div className="flex items-start gap-1">
            <code
              data-testid="worker-ssh-command"
              onClick={armPollingIfLocalMode}
              className="min-w-0 flex-1 select-all break-all rounded bg-black/30 px-1.5 py-1 font-mono text-[10px] leading-snug text-foreground/90"
            >
              {sshCommand}
            </code>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-6 w-6 shrink-0"
              title={copiedSsh ? "Copied" : "Copy SSH command"}
              aria-label={copiedSsh ? "Copied SSH command" : "Copy SSH tunnel command"}
              onClick={() => void handleCopySsh()}
            >
              {copiedSsh ? (
                <Check className="h-3 w-3 text-green-500" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
            </Button>
          </div>
        </div>
      ) : null}

      {enableInvite && (
        <div className="space-y-1">
          {inviteError && !remoteListenerFailed && (
            <div
              role="alert"
              className="flex items-start gap-1.5 rounded bg-red-500/10 border border-red-500/30 px-2 py-1 text-[10px] text-red-400"
            >
              <AlertTriangle className="h-3 w-3 shrink-0 mt-0.5" />
              <span className="flex-1">{inviteError}</span>
            </div>
          )}

          <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
            {inviteLoading ? (
              <>
                <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                <span>Preparing pairing code…</span>
              </>
            ) : inviteExpired ? (
              <>
                <AlertTriangle className="h-3 w-3 text-amber-400 shrink-0" />
                <span className="text-amber-400">This code expired. Make a new one.</span>
                <button
                  type="button"
                  onClick={() => refreshInviteSession()}
                  className="ml-auto inline-flex items-center gap-0.5 text-primary hover:underline"
                >
                  <RefreshCw className="h-2.5 w-2.5" />
                  New code
                </button>
              </>
            ) : inviteSession && !remoteListenerFailed ? (
              <>
                <Loader2
                  className={cn(
                    "h-3 w-3 shrink-0",
                    isListening ? "animate-spin text-primary" : "",
                  )}
                />
                <span>
                  {isListening
                    ? `Waiting for worker… expires in ${formatRemainingMins(inviteSession.expiresAt, nowSecs)}`
                    : `Copy the command or code to start listening · expires in ${formatRemainingMins(inviteSession.expiresAt, nowSecs)}`}
                </span>
                <button
                  type="button"
                  title="Make a fresh pairing code (the old one stops working)"
                  onClick={() => refreshInviteSession()}
                  className="ml-auto inline-flex items-center gap-0.5 text-muted-foreground hover:text-foreground"
                >
                  <RefreshCw className="h-2.5 w-2.5" />
                  New code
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

type CodeRead = { info: PairingCodeInfo } | { error: string } | { short: string };

/**
 * What pasted text says about reaching the worker — a worker's pairing code,
 * a short code standing for one, or a legacy JSON ticket — or why it can't be
 * used (SLEAP's own code, an incomplete paste, a misspelled word, not a code).
 */
async function readCodeInfo(text: string): Promise<CodeRead> {
  const trimmed = text.trim();
  if (isShortCode(trimmed)) {
    if (!getCodesUrl()) return { error: MSG_SHORT_CODES_OFF };
    try {
      return { short: parseShortCode(trimmed).code };
    } catch (err) {
      return { error: err instanceof ShortCodeError ? err.message : NOT_A_CODE };
    }
  }
  if (isPairCode(trimmed)) {
    try {
      const t = await decodePairCode(trimmed);
      return {
        info: { nodeId: t.node_id, expiresAt: t.expires_at, addrs: t.addrs, hasRelay: !!t.iroh },
      };
    } catch (err) {
      return { error: err instanceof PairCodeError ? err.message : NOT_A_CODE };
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
      info: {
        nodeId: typeof t.node_id === "string" ? t.node_id : undefined,
        expiresAt: t.expires_at,
        addrs: t.addrs ?? [],
        hasRelay: !!parseTicketIroh(t.iroh)?.relayUrl,
      },
    };
  } catch {
    return { error: NOT_A_CODE };
  }
}

/**
 * How to reach the worker behind a long code a short code stood for: the
 * same decision the box makes for a pasted code, including the web app's
 * same-machine probe.
 */
async function planForLongCode(
  text: string,
  opts: { irohAvailable: boolean; addrText: string },
): Promise<PairingPlan> {
  const read = await readCodeInfo(text);
  if ("error" in read) return { kind: "error", message: read.error };
  if (!("info" in read)) return { kind: "error", message: NOT_A_CODE };
  const info = read.info;
  const probe =
    !opts.irohAvailable &&
    info.addrs.length === 0 &&
    info.hasRelay &&
    info.nodeId &&
    !opts.addrText.trim()
      ? await probeLocalWorker(info.nodeId)
      : null;
  return planPairing(info, {
    irohAvailable: opts.irohAvailable,
    addrOverride: opts.addrText,
    localProbeUrl: probe,
  });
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
  /** Only the paste box, without the command (re-pairing a known worker with its code). */
  pasteOnly?: boolean;
}

/**
 * The Add Worker screen: the command with SLEAP's code (and "Copy code
 * only") on top, and an always-visible box for a worker's code below.
 * Whichever side made the code, it is pasted on the other side.
 */

export function PairWorkerForm({
  onPaired,
  onCancel,
  showCancel,
  pasteOnly = false,
}: PairWorkerFormProps) {
  const pairWithTicket = useConnectStore((s) => s.pairWithTicket);

  const [ticketText, setTicketText] = useState("");
  const [addrText, setAddrText] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [pairing, setPairing] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [codeRead, setCodeRead] = useState<CodeRead | undefined>(undefined);
  const codeInfo = codeRead && "info" in codeRead ? codeRead.info : null;
  const [probingLocal, setProbingLocal] = useState(false);
  const [localProbeUrl, setLocalProbeUrl] = useState<string | null>(null);

  const irohAvailable = irohTransportAvailable();

  useEffect(() => {
    if (!ticketText.trim()) {
      setCodeRead(undefined);
      setLocalProbeUrl(null);
      setProbingLocal(false);
      return;
    }
    let cancelled = false;
    void readCodeInfo(ticketText).then((read) => {
      if (!cancelled) setCodeRead(read);
    });
    return () => {
      cancelled = true;
    };
  }, [ticketText]);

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

  const shortCode = codeRead && "short" in codeRead ? codeRead.short : null;
  const plan: PairingPlan | null =
    codeRead === undefined
      ? null
      : "error" in codeRead
        ? { kind: "error", message: codeRead.error }
        : "short" in codeRead
          ? {
              kind: "ready",
              transport: irohAvailable ? "iroh" : "ws",
              detail: "Short code: Pair fetches the worker's full code, then connects.",
            }
          : planPairing(codeRead.info, { irohAvailable, addrOverride: addrText, localProbeUrl });
  const showAddress =
    !shortCode && (advancedOpen || (plan?.kind === "needs-address" && !probingLocal));

  const finishPair = async (text: string, ready: Extract<PairingPlan, { kind: "ready" }>) => {
    const resolvedAddr = addrText.trim() || ready.resolvedAddr || undefined;
    await pairWithTicket(text.trim(), resolvedAddr, { transport: ready.transport });
    setTicketText("");
    setAddrText("");
    setAdvancedOpen(false);
    onPaired?.();
  };

  const handlePair = async () => {
    if (plan?.kind !== "ready") return;
    setPairing(true);
    setPairError(null);
    try {
      if (shortCode) {
        const url = getCodesUrl();
        if (!url) throw new ShortCodeError(MSG_SHORT_CODES_OFF, "off");
        // The short code is used up now, whatever happens next; the long code
        // it stood for stays valid for its own few minutes.
        const longCode = await new CodesClient(url).redeem(shortCode);
        const longPlan = await planForLongCode(longCode, { irohAvailable, addrText });
        if (longPlan.kind !== "ready") {
          // Show the long code and why it can't connect as-is (e.g. the
          // address box), exactly as if it had been pasted.
          setTicketText(longCode);
          return;
        }
        await finishPair(longCode, longPlan);
      } else {
        await finishPair(ticketText, plan);
      }
    } catch (err) {
      setPairError(err instanceof Error ? err.message : "Failed to pair with worker");
    } finally {
      setPairing(false);
    }
  };
  const codesOn = getCodesUrl() !== null;

  return (
    <div className="space-y-2">
      {!pasteOnly && <WorkerQuickStart enableInvite onPaired={onPaired} />}

      <div
        data-testid="paste-worker-code"
        className="bg-zinc-800/50 border border-border rounded-md p-2.5 space-y-2"
      >
        <h3 className="text-[11px] font-medium text-foreground/90">
          {pasteOnly ? "Paste the worker's code" : "Or paste the worker's code"}
        </h3>

          <div className="space-y-2">
            <p className="text-[10px] text-muted-foreground leading-relaxed">
              The code{" "}
              <code className="bg-black/30 px-1 py-0.5 rounded text-[10px] font-mono">
                sleap-connect serve
              </code>{" "}
              printed on the worker{codesOn ? ", or its short code" : ""}. For a fresh one, run{" "}
              <code className="bg-black/30 px-1 py-0.5 rounded text-[10px] font-mono">
                sleap-connect pair
              </code>{" "}
              there.
            </p>
            <textarea
              rows={2}
              spellCheck={false}
              value={ticketText}
              onChange={(e) => setTicketText(e.target.value)}
              placeholder={codesOn ? "sleap-… or 7-guitarist-revenge" : "sleap-…"}
              aria-label="Worker's pairing code"
              className="w-full resize-none rounded-md border border-border bg-zinc-900 px-2 py-1.5 text-xs font-mono break-all focus:outline-none focus:ring-1 focus:ring-ring"
            />
            {probingLocal && (
              <p className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                Checking for this worker on this computer…
              </p>
            )}
            {!probingLocal && plan && <PlanLine plan={plan} />}
            {plan?.kind !== "needs-address" && !shortCode && (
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
                    ? "Worker address (this computer or SSH tunnel — use remote pairing for other machines)"
                    : "Worker address (this computer or SSH tunnel)"}
                </label>
                <input
                  id="pair-worker-address"
                  type="text"
                  value={addrText}
                  onChange={(e) => setAddrText(e.target.value)}
                  placeholder="ws://127.0.0.1:9631"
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
      </div>
    </div>
  );
}
