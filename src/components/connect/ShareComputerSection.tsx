/**
 * "Share This Computer" — Desktop-managed `sleap-connect` worker section.
 *
 * Mirrors `ClaudeConnectorSection.tsx` styling: off by default, local-only
 * exposure by default, native folder picker with `/` and `$HOME` guardrails,
 * external CLI worker detection + targeted stop, left-over worker detection,
 * an "update sleap-connect" state when it is too old to be managed, opt-in
 * menu-bar/system-tray mode, pairing code copy with fingerprint,
 * paired-device revocation, GPU contention notice, and a live log tail.
 *
 * Every stop here (toggle off, Stop, Restart) goes through
 * `requestStopServing` / `requestRestartSharing`, which ask first when the
 * worker is running a remote job.
 *
 * Desktop only (`isTauri`).
 */
import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FolderPlus,
  Globe,
  HardDrive,
  Laptop,
  Loader2,
  Power,
  RefreshCw,
  Terminal,
  Trash2,
  Wifi,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { isTauri } from "@/platform/index";
import { MSG_SHORT_CODES_UNAVAILABLE } from "@/lib/protocolV1/shortCodeOffer";
import { ActiveStatusErrorBanner, CliErrorDetails } from "./StatusErrorNotice";
import {
  requestRestartSharing,
  requestStopOtherWorkers,
  requestStopServing,
} from "@/lib/managedWorkerStop";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useTrainingStore } from "@/stores/trainingStore";
import { useInferenceStore } from "@/stores/inferenceStore";
import {
  isManagedWorkerActive,
  shortWorkerFingerprint,
  useManagedWorkerStore,
  type ManagedWorkerScope,
} from "@/stores/managedWorkerStore";

const REFRESH_MS = 4000;

export interface ShareComputerSectionProps {
  /** Optional directory picker override for unit tests. */
  pickDirectory?: () => Promise<string | null>;
  /** Optional home directory resolver override for unit tests. */
  resolveHomeDir?: () => Promise<string | null>;
}

const SCOPE_OPTIONS: {
  value: ManagedWorkerScope;
  label: string;
  description: string;
  icon: typeof Laptop;
}[] = [
  {
    value: "local",
    label: "Local / SSH",
    description: "Loopback only (127.0.0.1). Reachable locally or through an SSH tunnel.",
    icon: Laptop,
  },
  {
    value: "lan",
    label: "Local network / VPN",
    description: "Direct end-to-end encrypted QUIC on your LAN or VPN. No relay server.",
    icon: Wifi,
  },
  {
    value: "remote",
    label: "Remote (anywhere)",
    description:
      "Direct P2P when possible, with encrypted fallback via us.relay.sleap.ai / eu.relay.sleap.ai.",
    icon: Globe,
  },
];

async function defaultPickDirectory(): Promise<string | null> {
  const { open } = await import("@/lib/nativeDialog");
  const picked = await open({ directory: true, multiple: false, title: "Choose folder to share" });
  if (typeof picked === "string") return picked;
  if (Array.isArray(picked) && typeof picked[0] === "string") return picked[0];
  return null;
}

async function defaultResolveHomeDir(): Promise<string | null> {
  try {
    const { homeDir } = await import("@tauri-apps/api/path");
    return await homeDir();
  } catch {
    return null;
  }
}

function formatExpiry(expiresAt: number | null): string | null {
  if (!expiresAt) return null;
  const mins = Math.max(1, Math.round((expiresAt - Date.now() / 1000) / 60));
  return mins === 1 ? "expires in ~1 min" : `expires in ~${mins} min`;
}

export function ShareComputerSection({
  pickDirectory = defaultPickDirectory,
  resolveHomeDir = defaultResolveHomeDir,
}: ShareComputerSectionProps = {}) {
  const networkScope = useManagedWorkerStore((s) => s.networkScope);
  const sharedFolders = useManagedWorkerStore((s) => s.sharedFolders);
  const closeToTray = useManagedWorkerStore((s) => s.closeToTray);
  const status = useManagedWorkerStore((s) => s.status);
  const busy = useManagedWorkerStore((s) => s.busy);
  const error = useManagedWorkerStore((s) => s.error);
  const folderWarning = useManagedWorkerStore((s) => s.folderWarning);
  const pairCode = useManagedWorkerStore((s) => s.pairCode);
  const pairCodeBusy = useManagedWorkerStore((s) => s.pairCodeBusy);
  const pairShortCode = useManagedWorkerStore((s) => s.pairShortCode);
  const revokingNodeId = useManagedWorkerStore((s) => s.revokingNodeId);
  const stoppingExternal = useManagedWorkerStore((s) => s.stoppingExternal);

  const start = useManagedWorkerStore((s) => s.start);
  const setNetworkScope = useManagedWorkerStore((s) => s.setNetworkScope);
  const addSharedFolder = useManagedWorkerStore((s) => s.addSharedFolder);
  const removeSharedFolder = useManagedWorkerStore((s) => s.removeSharedFolder);
  const setCloseToTray = useManagedWorkerStore((s) => s.setCloseToTray);
  const fetchPairCodeText = useManagedWorkerStore((s) => s.fetchPairCodeText);
  const revokeClient = useManagedWorkerStore((s) => s.revokeClient);

  const installStatus = useEnvironmentStore((s) => s.installStatus);
  const installTarget = useEnvironmentStore((s) => s.installTarget);

  const localTrainingRunning = useTrainingStore(
    (s) => s.status === "running" && !s._isRemote,
  );
  const localInferenceRunning = useInferenceStore(
    (s) => s.status === "running" && !s._isRemote,
  );

  const [copiedCode, setCopiedCode] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [installingConnect, setInstallingConnect] = useState(false);
  const homeDirRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    if (!isTauri) return;
    const refresh = () => void useManagedWorkerStore.getState().refresh();
    refresh();
    const timer = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!copiedCode) return;
    const t = setTimeout(() => setCopiedCode(false), 1800);
    return () => clearTimeout(t);
  }, [copiedCode]);

  if (!isTauri) return null;

  const isActive = isManagedWorkerActive(status);
  const isRunning = status?.state === "running";
  const isStarting = status?.state === "starting";
  const isStopping = status?.state === "stopping";
  const installed = status?.installed ?? true;
  const needsUpdate = installed && Boolean(status?.needs_update) && !isActive;
  const externalWorkers = status?.external_workers ?? [];
  const orphanedWorkers = status?.orphaned_workers ?? [];
  const hasLocalExternal = externalWorkers.some((w) => !w.different_host);
  const hasOrphan = orphanedWorkers.length > 0;
  const otherAppWorkers = status?.other_app_workers ?? [];
  const hasOtherApp = otherAppWorkers.length > 0;
  // What stopping another worker does to ITS running jobs. On Windows SLEAP
  // can't vouch for a job outliving its worker (the stop may kill a launcher
  // and everything under it), so it doesn't promise that there.
  const jobsAfterOtherStop =
    status?.let_jobs_finish_supported === false
      ? "On Windows, its running jobs may stop too; SLEAP asks first if any are running."
      : "Its running jobs keep running unless you choose to cancel them; SLEAP asks first.";
  const jobsLine = (w: { pid: number; running_jobs: number }) =>
    `${w.pid}${w.running_jobs > 0 ? ` · ${w.running_jobs} job${w.running_jobs === 1 ? "" : "s"} running` : ""}`;
  const localGpuBusy =
    Boolean(status?.local_gpu_busy) || localTrainingRunning || localInferenceRunning;
  const isInstallingSleapConnect =
    installingConnect ||
    (installStatus === "installing" && (installTarget?.includes("sleap-connect") ?? false));

  // Detect whether user changed scope or folders while worker is already running.
  const activeScope = status?.network_scope ?? null;
  const activeFolders = status?.shared_folders ?? [];
  const configDirtyWhileRunning =
    isRunning &&
    (activeScope !== networkScope ||
      activeFolders.length !== sharedFolders.length ||
      sharedFolders.some((f) => !activeFolders.includes(f)));

  const handleToggleShare = async (checked: boolean) => {
    if (checked) {
      await start();
    } else {
      await requestStopServing("stop");
    }
  };

  const handleTakeOverOrphan = async () => {
    if (!(await requestStopOtherWorkers("orphaned"))) return;
    if (!(useManagedWorkerStore.getState().status?.orphaned_workers ?? []).length) {
      await start();
    }
  };

  const handleInstallSleapConnect = async () => {
    if (isInstallingSleapConnect) return;
    setInstallingConnect(true);
    try {
      await useEnvironmentStore.getState().installSleapConnect();
      await useManagedWorkerStore.getState().refresh();
    } finally {
      setInstallingConnect(false);
    }
  };

  const handlePickFolder = async () => {
    if (homeDirRef.current === undefined) {
      homeDirRef.current = await resolveHomeDir();
    }
    const picked = await pickDirectory();
    if (!picked) return;
    addSharedFolder(picked, homeDirRef.current);
  };

  const handleCopyPairCode = async () => {
    // The short code once made; the long one when short codes are off or unavailable.
    const text = await fetchPairCodeText();
    if (!text) return;
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedCode(true);
    } catch {
      // Clipboard may be unavailable in headless tests; code is still shown in UI.
    }
  };

  const handleRestartWithChanges = async () => {
    await requestRestartSharing();
  };

  const fingerprint = shortWorkerFingerprint(pairCode?.node_id ?? status?.node_id);

  return (
    <section data-testid="share-computer-section" className="space-y-4 text-xs">
      {/* Header & master toggle */}
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <h4 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Share this computer
          </h4>
          {isRunning && (
            <span
              data-testid="share-computer-live-badge"
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
              {status.running_jobs > 0
                ? `${status.running_jobs} job${status.running_jobs === 1 ? "" : "s"} running`
                : "Idle"}
            </span>
          )}
          {isStarting && (
            <span className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] bg-amber-500/15 text-amber-300 border border-amber-500/30">
              <Loader2 className="h-2.5 w-2.5 animate-spin" />
              Starting…
            </span>
          )}
          {isStopping && (
            <span className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] bg-muted text-muted-foreground border border-border">
              <Loader2 className="h-2.5 w-2.5 animate-spin" />
              Stopping…
            </span>
          )}
          {(busy || isStarting || isStopping) && (
            <Loader2 className="ml-auto h-3.5 w-3.5 animate-spin text-muted-foreground" />
          )}
        </div>

        <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border bg-card/60 p-3">
          <Checkbox
            checked={isActive}
            disabled={
              // While starting, `busy` is set but unchecking must still work:
              // it stops (kills) the starting worker.
              (busy && !isActive) ||
              isStopping ||
              !installed ||
              (!isActive && (needsUpdate || hasLocalExternal || hasOrphan || hasOtherApp))
            }
            onCheckedChange={(v) => void handleToggleShare(v === true)}
            aria-label="Share this computer for remote training & inference"
            className="mt-0.5"
          />
          <span className="space-y-0.5">
            <span className="block font-medium text-foreground">
              Share this computer for remote training &amp; inference
            </span>
            <span className="block text-[11px] text-muted-foreground leading-snug">
              Runs a SLEAP Connect worker owned by this desktop app so your other devices can
              submit training and inference jobs to this computer&apos;s GPU. Stops when SLEAP
              quits (or within seconds if SLEAP crashes) unless menu-bar mode is enabled below.
            </span>
          </span>
        </label>
      </div>

      {/* Not installed CTA */}
      {status && !installed && (
        <div
          data-testid="share-computer-install-cta"
          className="rounded-md border border-sky-500/30 bg-sky-500/10 p-3 space-y-2"
        >
          <div className="flex items-start gap-2">
            <Download className="h-4 w-4 text-sky-400 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <p className="font-medium text-foreground">sleap-connect is not installed</p>
              <p className="text-[11px] text-muted-foreground">
                Install the <code className="font-mono">sleap-connect</code> CLI tool with{" "}
                <code className="font-mono">uv</code> to share this computer.
              </p>
            </div>
          </div>
          <Button
            size="sm"
            variant="default"
            className="h-7 text-xs"
            disabled={isInstallingSleapConnect}
            onClick={() => void handleInstallSleapConnect()}
          >
            {isInstallingSleapConnect ? (
              <>
                <Loader2 className="h-3 w-3 mr-1.5 animate-spin" />
                Installing sleap-connect…
              </>
            ) : (
              <>
                <Download className="h-3 w-3 mr-1.5" />
                Install sleap-connect
              </>
            )}
          </Button>
        </div>
      )}

      {/* Installed but too old to be managed (no managed API) */}
      {status && needsUpdate && (
        <div
          data-testid="share-computer-update-cta"
          className="rounded-md border border-sky-500/30 bg-sky-500/10 p-3 space-y-2"
        >
          <div className="flex items-start gap-2">
            <Download className="h-4 w-4 text-sky-400 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <p className="font-medium text-foreground">
                sleap-connect on this computer needs updating
              </p>
              <p className="text-[11px] text-muted-foreground">
                The installed <code className="font-mono">sleap-connect</code> can&apos;t be run
                by SLEAP yet. Update it to share this computer.
              </p>
            </div>
          </div>
          <Button
            size="sm"
            variant="default"
            className="h-7 text-xs"
            disabled={isInstallingSleapConnect}
            onClick={() => void handleInstallSleapConnect()}
          >
            {isInstallingSleapConnect ? (
              <>
                <Loader2 className="h-3 w-3 mr-1.5 animate-spin" />
                Updating sleap-connect…
              </>
            ) : (
              <>
                <Download className="h-3 w-3 mr-1.5" />
                Update sleap-connect
              </>
            )}
          </Button>
          {status.status_error && (
            <CliErrorDetails text={status.status_error} testId="share-computer-update-details" />
          )}
        </div>
      )}

      {/* Managed worker left over from an earlier SLEAP session */}
      {hasOrphan && !isActive && (
        <div
          data-testid="orphaned-worker-banner"
          className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 space-y-2"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-1 flex-1 min-w-0">
              <p className="font-medium text-amber-200">
                A sharing worker from an earlier SLEAP session is still running
              </p>
              <p className="text-[11px] text-amber-200/80 leading-snug">
                SLEAP started it before (PID {orphanedWorkers.map(jobsLine).join(", ")}) but no
                longer controls it. Stop it, or stop it and share from this SLEAP window.{" "}
                {jobsAfterOtherStop}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs border-amber-500/40 text-amber-200 hover:bg-amber-500/20"
              disabled={stoppingExternal || busy}
              onClick={() => void requestStopOtherWorkers("orphaned")}
            >
              <Power className="h-3 w-3 mr-1.5" />
              Stop it
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs border-amber-500/40 text-amber-200 hover:bg-amber-500/20"
              disabled={stoppingExternal || busy || needsUpdate}
              onClick={() => void handleTakeOverOrphan()}
            >
              <RefreshCw className="h-3 w-3 mr-1.5" />
              Stop it and share from here
            </Button>
          </div>
        </div>
      )}

      {/* Another running SLEAP is sharing this computer */}
      {hasOtherApp && !isActive && (
        <div
          data-testid="other-app-worker-banner"
          className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 space-y-2"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-1 flex-1 min-w-0">
              <p className="font-medium text-amber-200">
                Another running copy of SLEAP is sharing this computer
              </p>
              <p className="text-[11px] text-amber-200/80 leading-snug">
                Its worker (PID {otherAppWorkers.map(jobsLine).join(", ")}) belongs to a SLEAP
                that is still open. Manage sharing there, or stop its sharing from here.{" "}
                {jobsAfterOtherStop}
              </p>
            </div>
          </div>
          <Button
            size="sm"
            variant="outline"
            className="h-7 text-xs border-amber-500/40 text-amber-200 hover:bg-amber-500/20"
            disabled={stoppingExternal || busy}
            onClick={() => void requestStopOtherWorkers("other_app")}
          >
            <Power className="h-3 w-3 mr-1.5" />
            Stop its sharing
          </Button>
        </div>
      )}

      {/* External CLI worker warning banner */}
      {externalWorkers.length > 0 && (
        <div
          data-testid="external-worker-banner"
          className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 space-y-2"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-1 flex-1 min-w-0">
              <p className="font-medium text-amber-200">
                External CLI worker already running
              </p>
              <p className="text-[11px] text-amber-200/80 leading-snug">
                Another <code className="font-mono">sleap-connect</code> process (
                {externalWorkers
                  .map(
                    (w) =>
                      `${w.mode || "cli"} · PID ${w.pid}${w.running_jobs > 0 ? ` · ${w.running_jobs} job${w.running_jobs === 1 ? "" : "s"}` : ""}`,
                  )
                  .join(", ")}
                ) is running on this computer. Stop it first to manage sharing from SLEAP
                Desktop. {jobsAfterOtherStop}
              </p>
            </div>
          </div>
          {hasLocalExternal && (
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs border-amber-500/40 text-amber-200 hover:bg-amber-500/20"
              disabled={stoppingExternal}
              onClick={() => void requestStopOtherWorkers("external")}
            >
              {stoppingExternal ? (
                <>
                  <Loader2 className="h-3 w-3 mr-1.5 animate-spin" />
                  Stopping CLI worker…
                </>
              ) : (
                <>
                  <Power className="h-3 w-3 mr-1.5" />
                  Stop CLI worker
                </>
              )}
            </Button>
          )}
        </div>
      )}

      {/* Local GPU contention warning */}
      {localGpuBusy && (
        <div
          data-testid="share-gpu-contention-warning"
          className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-[11px] text-amber-200"
        >
          <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0 mt-0.5" />
          <span>
            Local training or inference is using this computer&apos;s GPU. While it runs, remote
            jobs wait in the queue so the two don&apos;t compete for GPU memory.
          </span>
        </div>
      )}

      {/* Error banner */}
      {(error || status?.error) && (
        <div
          data-testid="share-computer-error"
          className="rounded-md border border-red-500/30 bg-red-500/10 p-2.5 text-[11px] text-red-300"
        >
          {error ?? status?.error}
        </div>
      )}
      {isActive && status?.status_error && (
        <ActiveStatusErrorBanner
          statusError={status.status_error}
          kind={status.status_error_kind}
          updating={isInstallingSleapConnect}
          onUpdate={() => void handleInstallSleapConnect()}
        />
      )}

      {/* Network scope selector */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-medium text-foreground">Network access</div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          {SCOPE_OPTIONS.map((opt) => {
            const Icon = opt.icon;
            const selected = networkScope === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                data-testid={`scope-option-${opt.value}`}
                aria-pressed={selected}
                onClick={() => setNetworkScope(opt.value)}
                className={`flex flex-col items-start gap-1 rounded-md border p-2.5 text-left transition-colors ${
                  selected
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-border bg-card/40 text-muted-foreground hover:text-foreground hover:bg-accent/40"
                }`}
              >
                <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <Icon className="h-3.5 w-3.5" />
                  {opt.label}
                </span>
                <span className="text-[10px] leading-snug text-muted-foreground">
                  {opt.description}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Shared folders */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-[11px] font-medium text-foreground">Shared folders</div>
            <p className="text-[10px] text-muted-foreground">
              Optional. Only folders added here can be browsed by paired devices. Your home folder
              and filesystem root are never shared.
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-xs shrink-0"
            onClick={() => void handlePickFolder()}
          >
            <FolderPlus className="h-3.5 w-3.5 mr-1.5" />
            Add folder…
          </Button>
        </div>

        {folderWarning && (
          <p
            data-testid="share-folder-warning"
            className="rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-300"
          >
            {folderWarning}
          </p>
        )}

        {sharedFolders.length > 0 ? (
          <ul className="space-y-1" data-testid="shared-folders-list">
            {sharedFolders.map((folder) => (
              <li
                key={folder}
                className="flex items-center gap-2 rounded border border-border bg-muted/40 px-2.5 py-1.5"
              >
                <HardDrive className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                <span className="font-mono text-[11px] truncate flex-1" title={folder}>
                  {folder}
                </span>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="h-5 w-5 text-muted-foreground hover:text-red-400"
                  aria-label={`Remove ${folder}`}
                  onClick={() => removeSharedFolder(folder)}
                >
                  <X className="h-3 w-3" />
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="rounded border border-dashed border-border px-2.5 py-2 text-[11px] text-muted-foreground">
            No folders shared. Paired devices can still submit training data directly or via SLEAP
            Share.
          </p>
        )}
      </div>

      {/* Restart banner when config changed while running */}
      {configDirtyWhileRunning && (
        <div
          data-testid="share-restart-needed"
          className="flex items-center justify-between gap-2 rounded-md border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-[11px] text-sky-200"
        >
          <span>Network scope or shared folders changed. Restart sharing to apply.</span>
          <Button
            size="xs"
            variant="outline"
            className="h-6 text-[11px] border-sky-500/40"
            disabled={busy}
            onClick={() => void handleRestartWithChanges()}
          >
            <RefreshCw className="h-3 w-3 mr-1" />
            Restart
          </Button>
        </div>
      )}

      {/* Opt-in menu bar / system tray */}
      <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border/80 bg-muted/20 p-2.5">
        <Checkbox
          checked={closeToTray}
          onCheckedChange={(v) => void setCloseToTray(v === true)}
          aria-label="Keep serving in menu bar / system tray when window closes"
          className="mt-0.5"
        />
        <span className="space-y-0.5">
          <span className="block font-medium text-foreground">
            Keep serving in menu bar / system tray when window closes
          </span>
          <span className="block text-[10px] text-muted-foreground">
            When enabled and sharing is active, closing the last SLEAP window hides it to the menu
            bar / system tray instead of quitting. Use <strong>Stop Serving &amp; Quit</strong> from
            the tray menu to exit completely. If this desktop can&apos;t show a tray icon, closing
            the window quits as usual.
          </span>
        </span>
      </label>

      {/* Running controls: live status, pairing code, paired devices, log tail */}
      {isRunning && status && (
        <div className="space-y-3 rounded-md border border-border bg-card/50 p-3">
          {/* Live access & jobs readout */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
            <div className="space-y-0.5">
              <div className="font-medium text-foreground">
                {status.worker_name || "This Computer"}
                {fingerprint && (
                  <span className="ml-2 font-mono text-[10px] font-normal text-muted-foreground">
                    {fingerprint}
                  </span>
                )}
              </div>
              <div className="text-[11px] text-muted-foreground">
                {status.network_scope === "remote"
                  ? `Remote via ${status.relay_host || "us.relay.sleap.ai"}`
                  : status.network_scope === "lan"
                    ? "Local network / VPN (direct E2EE)"
                    : "Local / SSH only (127.0.0.1)"}
                {status.port ? ` · port ${status.port}` : ""}
                {` · ${status.running_jobs} running, ${status.queued_jobs} queued`}
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="default"
                className="h-7 text-xs"
                disabled={pairCodeBusy}
                onClick={() => void handleCopyPairCode()}
              >
                {pairCodeBusy ? (
                  <Loader2 className="h-3 w-3 mr-1.5 animate-spin" />
                ) : copiedCode ? (
                  <Check className="h-3 w-3 mr-1.5 text-emerald-300" />
                ) : (
                  <Copy className="h-3 w-3 mr-1.5" />
                )}
                {copiedCode ? "Copied code" : "Copy pairing code"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 text-xs text-muted-foreground hover:text-amber-400"
                disabled={busy}
                onClick={() => void requestStopServing("stop")}
              >
                <Power className="h-3 w-3 mr-1" />
                Stop
              </Button>
            </div>
          </div>

          {/* Generated pairing code display */}
          {pairCode && (
            <div
              data-testid="managed-worker-pair-code"
              className="rounded border border-border bg-muted/50 p-2 space-y-1"
            >
              <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                <span>
                  {pairShortCode.status === "ready"
                    ? "Type it into Add Worker ▸ Worker already running? in SLEAP on another device"
                    : "Paste it into Add Worker in SLEAP on another device"}
                  {fingerprint ? ` · Fingerprint ${fingerprint}` : ""}
                </span>
                {pairShortCode.status === "ready" ? (
                  <span>renewed before it expires</span>
                ) : (
                  formatExpiry(pairCode.expires_at) && <span>{formatExpiry(pairCode.expires_at)}</span>
                )}
              </div>
              {pairShortCode.status === "ready" ? (
                <code
                  data-testid="managed-worker-short-code"
                  className="block select-all font-mono text-sm font-semibold text-foreground"
                >
                  {pairShortCode.code}
                </code>
              ) : pairShortCode.status === "making" ? (
                <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  Making a short code…
                </div>
              ) : pairShortCode.status === "sent" ? (
                <div className="text-[11px] text-emerald-400">
                  The other device took the code and is connecting.
                </div>
              ) : (
                <>
                  <code className="block select-all break-all font-mono text-[11px] text-foreground">
                    {pairCode.code}
                  </code>
                  {pairShortCode.status === "unavailable" && (
                    <div className="text-[10px] text-muted-foreground/80">
                      {MSG_SHORT_CODES_UNAVAILABLE}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* Paired devices list */}
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-foreground">
              Paired devices ({status.paired_devices.length})
            </div>
            {status.paired_devices.length === 0 ? (
              <p className="text-[11px] text-muted-foreground">
                No paired devices yet. Click <strong>Copy pairing code</strong> to pair another
                computer or browser.
              </p>
            ) : (
              <ul className="space-y-1" data-testid="managed-worker-paired-devices">
                {status.paired_devices.map((dev) => (
                  <li
                    key={dev.node_id}
                    className="flex items-center justify-between gap-2 rounded border border-border bg-background/50 px-2.5 py-1.5"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-foreground truncate">
                        {dev.name || "Unnamed device"}
                      </div>
                      <div className="text-[10px] text-muted-foreground font-mono truncate">
                        {shortWorkerFingerprint(dev.node_id)}
                        {dev.platform ? ` · ${dev.platform}` : ""}
                        {dev.app_version ? ` ${dev.app_version}` : ""}
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="h-6 text-[11px] text-muted-foreground hover:text-red-400 shrink-0"
                      disabled={revokingNodeId === dev.node_id}
                      onClick={() => void revokeClient(dev.node_id)}
                    >
                      {revokingNodeId === dev.node_id ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <>
                          <Trash2 className="h-3 w-3 mr-1" />
                          Revoke
                        </>
                      )}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Collapsible live worker log tail */}
          <div className="pt-1 border-t border-border/60">
            <button
              type="button"
              data-testid="managed-worker-logs-toggle"
              onClick={() => setLogsOpen((o) => !o)}
              className="flex items-center gap-1.5 text-[11px] text-muted-foreground hover:text-foreground"
            >
              {logsOpen ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
              <Terminal className="h-3 w-3" />
              Worker logs ({status.logs.length})
            </button>
            {logsOpen && (
              <pre
                data-testid="managed-worker-logs"
                className="mt-1.5 max-h-44 overflow-auto rounded bg-black/40 border border-border p-2 font-mono text-[10px] text-muted-foreground whitespace-pre-wrap break-all"
              >
                {status.logs.length > 0 ? status.logs.join("\n") : "(no log output yet)"}
              </pre>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
