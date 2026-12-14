import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  ExternalLink,
  Info,
  Loader2,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useDocsUrl } from "@/lib/docsUrl";
import { openExternal } from "@/lib/openExternal";
import { irohTransportAvailable } from "@/lib/protocolV1/transport";
import { cn } from "@/lib/utils";
import {
  buildSshTunnelCommand,
  buildUvInstallCommand,
  buildWorkerBackgroundCommands,
  buildWorkerUvxCommand,
  type WorkerOs,
} from "@/lib/workerCommand";
import { useConnectStore } from "@/stores/connectStore";
import { useShortCodeOffer } from "./useShortCodeOffer";

/** "Docs ↗" to the Remote Compute guide. */
export function DocsLink({ href }: { href: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title="Open Remote Compute documentation"
      onClick={(e) => {
        e.preventDefault();
        void openExternal(href);
      }}
      className="inline-flex items-center gap-1 text-[10px] text-primary hover:underline shrink-0"
    >
      <BookOpen className="h-3 w-3" />
      Docs
      <ExternalLink className="h-2.5 w-2.5" />
    </a>
  );
}

/** Resolve the Remote Compute guide URL for the running app's docs channel. */
export function remoteComputeDocsUrl(docsBaseUrl: string): string {
  const base = docsBaseUrl.endsWith("/") ? docsBaseUrl : `${docsBaseUrl}/`;
  return `${base}guides/remote-compute/`;
}

function minsLeft(expiresAt: number, nowSecs: number): number {
  return Math.max(0, Math.ceil((expiresAt - nowSecs) / 60));
}

type Location = "remote" | "local";
type RunKind = "once" | "background";

function useCopy(): [boolean, (text: string) => Promise<void>] {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async (text: string) => {
    if (!navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      // Clipboard unavailable: the text is select-all, so it can be copied by hand.
    }
  };
  return [copied, copy];
}

function CommandBox({
  command,
  copyLabel,
  testId,
  onUse,
}: {
  command: string;
  copyLabel: string;
  testId?: string;
  /** Called when the command is copied or clicked (it is about to be used). */
  onUse?: () => void;
}) {
  const [copied, copy] = useCopy();
  return (
    <div className="flex items-start gap-1">
      <code
        data-testid={testId}
        onClick={onUse}
        className="min-w-0 flex-1 select-all whitespace-pre-wrap break-all rounded bg-black/30 px-1.5 py-1 font-mono text-[10px] leading-snug text-foreground/90"
      >
        {command}
      </code>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="h-6 w-6 shrink-0"
        title={copied ? "Copied" : copyLabel}
        aria-label={copied ? "Copied" : copyLabel}
        onClick={() => {
          onUse?.();
          void copy(command);
        }}
      >
        {copied ? <Check className="h-3 w-3 text-green-500" /> : <Copy className="h-3 w-3" />}
      </Button>
    </div>
  );
}

function TabRow<T extends string>({
  label,
  value,
  tabs,
  onChange,
}: {
  label: string;
  value: T;
  tabs: readonly { key: T; label: string }[];
  onChange: (key: T) => void;
}) {
  return (
    <div role="tablist" aria-label={label} className="flex border-b border-border">
      {tabs.map((t) => (
        <button
          key={t.key}
          type="button"
          role="tab"
          aria-selected={value === t.key}
          onClick={() => onChange(t.key)}
          className={cn(
            "-mb-px border-b-2 px-2 py-1 text-[10px] transition-colors",
            value === t.key
              ? "border-primary font-medium text-foreground"
              : "border-transparent text-muted-foreground hover:text-foreground",
          )}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

function InfoTip({ text }: { text: string }) {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={text}
            className="inline-flex text-muted-foreground/80 hover:text-foreground"
          >
            <Info className="h-3 w-3" />
          </button>
        </TooltipTrigger>
        <TooltipContent className="max-w-60 text-[11px]">{text}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function Step({ n, title, info, children }: { n: number; title: string; info: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5 text-[11px] font-medium text-foreground/90">
        <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-primary/20 text-[9px] text-primary">
          {n}
        </span>
        {title}
        <InfoTip text={info} />
      </div>
      {children}
    </div>
  );
}

function Section({
  title,
  open,
  onToggle,
  testId,
  children,
}: {
  title: string;
  open: boolean;
  onToggle: () => void;
  testId: string;
  children: ReactNode;
}) {
  return (
    <div data-testid={testId} className="space-y-2 border-t border-border pt-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex items-center gap-1 text-[11px] font-medium text-foreground/90 hover:text-foreground"
      >
        <ChevronRight className={cn("h-3 w-3 transition-transform", open && "rotate-90")} />
        {title}
      </button>
      {open && <div className="space-y-3 pl-4">{children}</div>}
    </div>
  );
}

export interface WorkerQuickStartProps {
  className?: string;
  /**
   * When true, acquires the shared invite session (SLEAP's pairing code) and
   * puts it, as a short code when short codes are on, in the start commands.
   */
  enableInvite?: boolean;
  /** Called right after SLEAP's code completes pairing. */
  onPaired?: () => void;
  /** The "paste the worker's code" controls, shown under "Worker already running?". */
  pasteBox?: ReactNode;
  /** Shows a Cancel button that calls this. */
  onCancel?: () => void;
  /** Inside a window that already has the "Add Worker" title and frame. */
  bare?: boolean;
}

/**
 * Add Worker: a location tab (Remote machine | SSH tunnel (localhost)),
 * then two sections.
 * - "Start Worker" (open): 1. install uv (OS tabs), 2. start sleap-connect in
 *   the data folder (Run once | Keep running in the background), each a
 *   command with SLEAP's code in it; the SSH tunnel line for local mode.
 * - "Worker already running?" (closed): the paste box for the code the worker
 *   printed, then SLEAP's code to type at its prompt.
 * The status line says what SLEAP is doing with its code. Local mode arms
 * `127.0.0.1:9631` polling only while chosen; the invite session is shared in
 * `connectStore`, so panels never bind duplicate iroh listeners.
 */
export function WorkerQuickStart({
  className,
  enableInvite = false,
  onPaired,
  pasteBox,
  onCancel,
  bare = false,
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
  const [chosenLocation, setLocation] = useState<Location>("remote");
  const location: Location = irohAvailable ? chosenLocation : "local";
  const thisOs: WorkerOs = navigator.userAgent.includes("Windows") ? "windows" : "unix";
  const [osPick, setOsPick] = useState<WorkerOs | null>(null);
  // A remote GPU machine is almost always Linux; this computer is what SLEAP runs on.
  const os: WorkerOs = osPick ?? (location === "remote" ? "unix" : thisOs);
  const [runKind, setRunKind] = useState<RunKind>("once");
  const [startOpen, setStartOpen] = useState(true);
  const [runningOpen, setRunningOpen] = useState(false);
  const [started, setStarted] = useState(false);
  const [approving, setApproving] = useState(false);
  const [nowSecs, setNowSecs] = useState(() => Date.now() / 1000);
  const [copiedCode, copyCode] = useCopy();

  const onPairedRef = useRef(onPaired);
  onPairedRef.current = onPaired;

  useEffect(() => {
    if (!enableInvite) return;
    return acquireInviteSession(() => {
      onPairedRef.current?.();
    });
  }, [enableInvite, acquireInviteSession]);

  // Never poll localhost while "Remote machine" is chosen.
  useEffect(() => {
    if (!enableInvite || !irohAvailable || !inviteSession || inviteExpired) return;
    if (location === "local") armInviteLocalPolling();
    else disarmInviteLocalPolling();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    enableInvite,
    irohAvailable,
    location,
    inviteSession?.inviteCode,
    inviteExpired,
    armInviteLocalPolling,
    disarmInviteLocalPolling,
  ]);

  const sleapCode = enableInvite && !inviteExpired ? (inviteSession?.inviteCode ?? null) : null;
  const shortOffer = useShortCodeOffer(sleapCode, inviteSession?.expiresAt ?? null);
  const shortCodeNow = shortOffer.status === "ready" ? shortOffer.code : null;

  // Restart the minutes counter whenever the code shown changes.
  useEffect(() => {
    if (!inviteSession || inviteExpired) return;
    setNowSecs(Date.now() / 1000);
    const timer = setInterval(() => setNowSecs(Date.now() / 1000), 30_000);
    return () => clearInterval(timer);
  }, [inviteSession, inviteExpired, shortCodeNow]);
  // The short code stands for the long one; fall back to the long code while
  // short codes are off, still being made, or unavailable.
  const pairCode = shortOffer.status === "ready" ? shortOffer.code : sleapCode;

  const markStarted = useCallback(() => {
    setStarted(true);
    if (!enableInvite || !inviteSession || inviteExpired) return;
    if (location === "local" && !inviteSession.localPollingArmed) armInviteLocalPolling();
  }, [enableInvite, inviteSession, inviteExpired, location, armInviteLocalPolling]);

  // Once the worker has SLEAP's code it dials back; in local mode that needs polling.
  useEffect(() => {
    if (shortOffer.status === "sent") markStarted();
  }, [shortOffer.status, markStarted]);

  const handleApprove = async () => {
    setApproving(true);
    try {
      await approveInviteOffer();
    } finally {
      setApproving(false);
    }
  };

  const onceCommand = buildWorkerUvxCommand({ mode: location, pairInvite: pairCode });
  const backgroundCommands = buildWorkerBackgroundCommands({ mode: location, pairInvite: pairCode });
  const docsHref = remoteComputeDocsUrl(docsUrl);

  const isListening =
    !!inviteSession &&
    !inviteExpired &&
    (location === "remote" ? inviteSession.hasIroh : inviteSession.localPollingArmed);

  // "Remote machine" needs the iroh invite listener: without it the code has
  // no way back to this app, so don't hand out a command that cannot pair.
  const remoteListenerFailed =
    enableInvite &&
    irohAvailable &&
    location === "remote" &&
    !!inviteSession &&
    !inviteExpired &&
    !inviteSession.hasIroh;

  const codeExpiresAt =
    shortOffer.status === "ready" ? shortOffer.expiresAt : (inviteSession?.expiresAt ?? 0);
  const codeChip = pairCode && shortOffer.status === "ready" && (
    <code className="rounded bg-black/30 px-1 py-px font-mono text-foreground">{shortOffer.code}</code>
  );

  const startSection = remoteListenerFailed ? (
    <div
      role="alert"
      data-testid="remote-pairing-unavailable"
      className="space-y-1 rounded bg-red-500/10 border border-red-500/30 px-2 py-1.5 text-[10px] text-red-400"
    >
      <div className="flex items-start gap-1.5">
        <AlertTriangle className="h-3 w-3 shrink-0 mt-0.5" />
        <span className="flex-1">
          Couldn&apos;t start remote pairing, so a worker on another machine can&apos;t reach this
          app{inviteError ? ` (${inviteError})` : ""}. Try again, or choose &ldquo;SSH tunnel (localhost)&rdquo;.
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
      <Step
        n={1}
        title="Install uv on the worker"
        info="Skip this if uv --version already works there."
      >
        <TabRow<WorkerOs>
          label="Worker OS"
          value={os}
          onChange={setOsPick}
          tabs={[
            { key: "unix", label: "Linux / macOS" },
            { key: "windows", label: "Windows" },
          ]}
        />
        <CommandBox command={buildUvInstallCommand(os)} copyLabel="Copy uv install command" testId="worker-uv-install-command" />
      </Step>
      <Step
        n={2}
        title="Start the worker in your data folder"
        info={
          runKind === "once"
            ? "Stops when you close the terminal. Paired devices can browse this folder and its subfolders."
            : "Installs sleap-connect and keeps it running after you close the terminal or SSH session. Paired devices can browse this folder and its subfolders."
        }
      >
        <TabRow<RunKind>
          label="How to run"
          value={runKind}
          onChange={setRunKind}
          tabs={[
            { key: "once", label: "Run once (recommended)" },
            { key: "background", label: "Keep running in the background" },
          ]}
        />
        <CommandBox
          command={runKind === "once" ? onceCommand : backgroundCommands}
          copyLabel="Copy worker command"
          testId={runKind === "once" ? "worker-uvx-command" : "worker-background-command"}
          onUse={markStarted}
        />
        {location === "local" && (
          <div className="space-y-1 pt-1">
            <p className="text-[10px] text-muted-foreground">
              {irohAvailable
                ? "Worker on another machine over SSH? Run this on this computer first:"
                : "Worker on another machine? Run this on this computer first:"}
            </p>
            <CommandBox
              command={buildSshTunnelCommand()}
              copyLabel="Copy SSH tunnel command"
              testId="worker-ssh-command"
              onUse={markStarted}
            />
          </div>
        )}
      </Step>
    </>
  );

  return (
    <div
      data-testid="worker-quick-start"
      className={cn(
        bare ? "space-y-3 text-left" : "bg-zinc-800/50 border border-border rounded-md p-2.5 space-y-2.5 text-left",
        className,
      )}
    >
      {!bare && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">
            Add Worker
          </span>
          <DocsLink href={docsHref} />
        </div>
      )}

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
              <span className="font-medium text-foreground truncate">{pendingInviteOffer.workerName}</span>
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
              <div className="font-mono text-muted-foreground truncate">{pendingInviteOffer.gpuSummary}</div>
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

      {irohAvailable ? (
        <div className="flex items-end gap-1.5">
          <div className="flex-1">
            <TabRow<Location>
              label="Worker location"
              value={location}
              onChange={setLocation}
              tabs={[
                { key: "remote", label: "Remote machine" },
                { key: "local", label: "SSH tunnel (localhost)" },
              ]}
            />
          </div>
          {location === "local" && (
            <span className="pb-1">
              <InfoTip text="For a worker you reach on 127.0.0.1: forwarded over SSH from another machine, or started in a terminal here. To let other devices use this computer, see Share this computer." />
            </span>
          )}
        </div>
      ) : (
        <p className="text-[10px] text-muted-foreground/80 leading-snug">
          The browser pairs with a worker on this computer or through an SSH tunnel (
          <code className="font-mono">127.0.0.1:9631</code>). For GPUs on other networks, use the
          desktop app.
        </p>
      )}

      <Section title="Start Worker" open={startOpen} onToggle={() => setStartOpen((o) => !o)} testId="start-worker-section">
        {startSection}
      </Section>

      {enableInvite && (
        <Section
          title="Worker already running?"
          open={runningOpen}
          onToggle={() => setRunningOpen((o) => !o)}
          testId="worker-running-section"
        >
          {pasteBox}
          {sleapCode && (
            <div
              data-testid="sleap-code-at-prompt"
              className="flex flex-wrap items-center gap-1.5 border-t border-dashed border-border pt-2 text-[10px] text-muted-foreground"
            >
              <span>Asked for a code instead? Type SLEAP&apos;s at its prompt:</span>
              {shortOffer.status === "ready" ? (
                <code className="rounded bg-black/30 px-1.5 py-0.5 font-mono text-[11px] text-foreground select-all">
                  {shortOffer.code}
                </code>
              ) : null}
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="h-5 px-1.5 text-[10px]"
                title="Copy SLEAP's pairing code, to paste at the worker's prompt"
                onClick={() => {
                  markStarted();
                  void copyCode(pairCode ?? sleapCode);
                }}
              >
                {copiedCode ? (
                  <Check className="h-2.5 w-2.5 mr-1 text-green-500" />
                ) : (
                  <Copy className="h-2.5 w-2.5 mr-1" />
                )}
                {copiedCode ? "Copied" : "Copy code"}
              </Button>
            </div>
          )}
        </Section>
      )}

      {enableInvite && (
        <div className="space-y-1 border-t border-border pt-2">
          {inviteError && !remoteListenerFailed && (
            <div
              role="alert"
              className="flex items-start gap-1.5 rounded bg-red-500/10 border border-red-500/30 px-2 py-1 text-[10px] text-red-400"
            >
              <AlertTriangle className="h-3 w-3 shrink-0 mt-0.5" />
              <span className="flex-1">{inviteError}</span>
            </div>
          )}
          <div data-testid="invite-status" className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
            {inviteLoading ? (
              <>
                <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                <span>Preparing your code…</span>
              </>
            ) : inviteExpired ? (
              <>
                <AlertTriangle className="h-3 w-3 text-amber-400 shrink-0" />
                <span className="text-amber-400">This code expired. Make a new one.</span>
              </>
            ) : inviteSession && !remoteListenerFailed ? (
              <span
                data-testid={shortOffer.status !== "off" ? "sleap-short-code" : undefined}
                className="flex min-w-0 flex-wrap items-center gap-1"
              >
                {shortOffer.status === "making" ? (
                  <>
                    <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                    Making a short code…
                  </>
                ) : shortOffer.status === "sent" ? (
                  <span className="flex items-center gap-1 text-green-400">
                    <CheckCircle2 className="h-3 w-3 shrink-0" />
                    The worker took the short code and is connecting.
                  </span>
                ) : shortOffer.status === "error" ? (
                  <span className="flex items-start gap-1 text-amber-400">
                    <AlertTriangle className="h-3 w-3 shrink-0 mt-px" />
                    {shortOffer.message}
                  </span>
                ) : started && isListening ? (
                  <>
                    <Loader2 className="h-3 w-3 shrink-0 animate-spin text-primary" />
                    Listening: the worker shows up here once it starts with your code {codeChip} ·{" "}
                    {minsLeft(codeExpiresAt, nowSecs)} min left
                  </>
                ) : (
                  <>
                    Your code{codeChip ? <> {codeChip}</> : null} works for{" "}
                    {minsLeft(codeExpiresAt, nowSecs)} more min.
                  </>
                )}
              </span>
            ) : null}
            <button
              type="button"
              title="Make a fresh pairing code (the old one stops working)"
              onClick={() => refreshInviteSession()}
              className="ml-auto inline-flex shrink-0 items-center gap-0.5 hover:text-foreground"
            >
              <RefreshCw className="h-2.5 w-2.5" />
              New code
            </button>
            {onCancel && (
              <button type="button" onClick={onCancel} className="shrink-0 hover:text-foreground">
                Cancel
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
