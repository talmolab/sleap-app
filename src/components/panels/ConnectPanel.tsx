import { useEffect, useRef, useState } from "react";
import { BookOpen, ExternalLink, Laptop, Loader2, Plug, Power, Trash2, Unplug } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useDocsUrl } from "@/lib/docsUrl";
import { openExternal } from "@/lib/openExternal";
import { isTauri } from "@/platform/index";
import { preferredTransport } from "@/lib/protocolV1/pairingPlan";
import { irohTransportAvailable, transportLabel, type TransportKind } from "@/lib/protocolV1/transport";
import { isPrunableOfflineEphemeral, useConnectStore } from "@/stores/connectStore";
import { useAppStore } from "@/stores/appStore";
import { isManagedWorkerActive, useManagedWorkerStore } from "@/stores/managedWorkerStore";
import { PairWorkerForm, remoteComputeDocsUrl } from "@/components/connect/PairWorkerForm";
import { forgetWorkerWithConfirm, stopWorkerWithConfirm } from "@/components/connect/forgetWorker";
import {
  badgeClassName,
  isIdleBackgroundNudgeDue,
  workerExposureBadge,
  workerLifecycleBadge,
} from "@/components/connect/workerBadges";

export function ConnectPanel() {
  const docsUrl = useDocsUrl();
  const docsHref = remoteComputeDocsUrl(docsUrl);
  const setConnectWindowOpen = useAppStore((s) => s.setConnectWindowOpen);
  const pairedWorkers = useConnectStore((s) => s.pairedWorkers);
  const connections = useConnectStore((s) => s.connections);
  const connectionPaths = useConnectStore((s) => s.connectionPaths);
  const workerInfo = useConnectStore((s) => s.workerInfo);
  const trackedJobs = useConnectStore((s) => s.trackedJobs);
  const selectedWorkerId = useConnectStore((s) => s.selectedWorkerId);
  const connectionStatus = useConnectStore((s) => s.connectionStatus);
  const connectionError = useConnectStore((s) => s.connectionError);
  const activeTransport = useConnectStore((s) => s.activeTransport);
  const connectToWorker = useConnectStore((s) => s.connectToWorker);
  const disconnect = useConnectStore((s) => s.disconnect);
  const pruneOfflineEphemeralWorkers = useConnectStore((s) => s.pruneOfflineEphemeralWorkers);
  const managedStatus = useManagedWorkerStore((s) => s.status);
  const managedActive = isManagedWorkerActive(managedStatus);

  const offlineEphemeralCount = pairedWorkers.filter((w) =>
    isPrunableOfflineEphemeral(w, connections[w.nodeId], trackedJobs),
  ).length;

  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [showPairForm, setShowPairForm] = useState(pairedWorkers.length === 0);
  const [connectingId, setConnectingId] = useState<string | null>(null);

  const irohAvailable = irohTransportAvailable();

  const autoClosedPairFormRef = useRef(false);
  useEffect(() => {
    if (!autoClosedPairFormRef.current && pairedWorkers.length > 0) {
      autoClosedPairFormRef.current = true;
      setShowPairForm(false);
    }
  }, [pairedWorkers.length]);

  useEffect(() => {
    import("@/lib/protocolV1/identity").then(({ getClientIdentity }) =>
      getClientIdentity().then((identity) => setDeviceId(identity.nodeId)),
    );
  }, []);

  const handleConnect = async (nodeId: string, transport?: TransportKind) => {
    setConnectingId(nodeId);
    try {
      await connectToWorker(nodeId, transport ? { transport } : undefined);
    } catch {
      // connectionError already reflects the failure
    } finally {
      setConnectingId(null);
    }
  };

  return (
    <div className="p-2 space-y-3">
      <div className="flex items-center gap-1.5">
        <Button
          size="sm"
          variant="outline"
          className="flex-1 h-7 text-xs"
          onClick={() => setConnectWindowOpen(true)}
        >
          <ExternalLink className="h-3 w-3 mr-1.5" />
          Open Connect window
        </Button>
        {!showPairForm && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs text-primary"
            asChild
          >
            <a
              href={docsHref}
              target="_blank"
              rel="noopener noreferrer"
              title="Open Remote Compute documentation"
              onClick={(e) => {
                e.preventDefault();
                void openExternal(docsHref);
              }}
            >
              <BookOpen className="h-3 w-3 mr-1" />
              Docs
            </a>
          </Button>
        )}
      </div>

      {isTauri && (
        <div
          data-testid="connect-panel-this-computer"
          className="rounded-md border border-border bg-card/60 p-2 space-y-1.5"
        >
          <div className="flex items-center gap-1.5 text-xs font-medium">
            <Laptop className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <span className="truncate">This Computer</span>
            <span
              className={`ml-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[9px] font-normal ${
                managedActive
                  ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                  : "bg-zinc-700/70 text-muted-foreground border border-zinc-600/40"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  managedActive ? "bg-emerald-400" : "bg-zinc-500"
                }`}
              />
              {managedStatus?.state === "starting"
                ? "Starting…"
                : managedStatus?.state === "running"
                  ? managedStatus.running_jobs > 0
                    ? `${managedStatus.running_jobs} job${managedStatus.running_jobs === 1 ? "" : "s"}`
                    : "Sharing"
                  : "Off"}
            </span>
          </div>
          <p className="text-[10px] text-muted-foreground leading-snug">
            {managedStatus?.state === "running"
              ? managedStatus.network_scope === "remote"
                ? `Remote via ${managedStatus.relay_host || "us.relay.sleap.ai"} · ${managedStatus.paired_devices.length} device${managedStatus.paired_devices.length === 1 ? "" : "s"}`
                : managedStatus.network_scope === "lan"
                  ? `LAN direct · ${managedStatus.paired_devices.length} device${managedStatus.paired_devices.length === 1 ? "" : "s"}`
                  : `Local / SSH · ${managedStatus.paired_devices.length} device${managedStatus.paired_devices.length === 1 ? "" : "s"}`
              : "Share this computer's GPU for remote training & inference."}
          </p>
          <Button
            size="sm"
            variant="outline"
            className="w-full h-6 text-[11px]"
            onClick={() => setConnectWindowOpen(true, "this-computer")}
          >
            {managedActive ? "Manage sharing…" : "Share this computer…"}
          </Button>
        </div>
      )}

      {connectionStatus === "error" && connectionError && (
        <div className="bg-red-500/8 border border-red-500/20 rounded-md p-2 text-[11px] text-red-400">
          {connectionError}
        </div>
      )}

      {pairedWorkers.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-1">
            <label className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">
              Paired workers ({pairedWorkers.length})
            </label>
            {offlineEphemeralCount > 0 && (
              <button
                type="button"
                onClick={() => pruneOfflineEphemeralWorkers()}
                className="text-[10px] text-muted-foreground hover:text-foreground underline"
              >
                Clear offline ({offlineEphemeralCount})
              </button>
            )}
          </div>
          {pairedWorkers.map((w) => {
            const isSelected = selectedWorkerId === w.nodeId;
            const isConnected = isSelected && connectionStatus === "connected";
            const isReconnecting = isSelected && connectionStatus === "reconnecting";
            const isConnecting =
              connectingId === w.nodeId || (isSelected && connectionStatus === "connecting");
            const route = preferredTransport(w, irohAvailable);
            const info = workerInfo[w.nodeId];
            const pathInfo = connectionPaths[w.nodeId];
            const liveRoute = connections[w.nodeId]?.route ?? (isConnected ? activeTransport ?? undefined : undefined);
            const lifecycle = workerLifecycleBadge(info, w.ephemeral);
            const exposure = isConnected ? workerExposureBadge(info, liveRoute, pathInfo) : null;
            const canStop = isConnected && info?.lifecycle?.remoteStopAllowed === true;
            const hasActiveJobs = trackedJobs.some(
              (j) => j.workerId === w.nodeId && j.state === "active",
            );
            const showIdleNudge = isConnected && isIdleBackgroundNudgeDue(info, hasActiveJobs);

            return (
              <div
                key={w.nodeId}
                className={`border rounded-md p-2 transition-colors ${
                  isConnected || isReconnecting
                    ? "bg-primary/10 border-primary"
                    : "bg-zinc-800/50 border-border"
                }`}
              >
                <div className="flex items-center gap-1.5 text-xs font-medium">
                  <span
                    className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                      isConnected ? "bg-green-500" : isReconnecting ? "bg-amber-500" : "bg-zinc-500"
                    }`}
                  />
                  <span className="truncate">{w.label}</span>
                  <div className="ml-auto flex items-center gap-0.5">
                    {canStop && (
                      <Button
                        variant="ghost"
                        size="xs"
                        className="h-5 w-5 p-0 text-muted-foreground hover:text-amber-400"
                        title="Stop remote worker"
                        aria-label={`Stop ${w.label}`}
                        onClick={() => void stopWorkerWithConfirm(w.nodeId)}
                      >
                        <Power className="h-3 w-3" />
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="xs"
                      className="h-5 w-5 p-0 text-muted-foreground hover:text-red-400"
                      title="Forget this worker"
                      onClick={() => void forgetWorkerWithConfirm(w.nodeId)}
                    >
                      <Trash2 className="h-3 w-3" />
                    </Button>
                  </div>
                </div>
                {(lifecycle || exposure) && (
                  <div className="flex flex-wrap items-center gap-1 mt-1">
                    {lifecycle && (
                      <span
                        title={lifecycle.title}
                        className={`rounded px-1.5 py-0.25 text-[9px] font-normal ${badgeClassName(lifecycle.tone)}`}
                      >
                        {lifecycle.label}
                      </span>
                    )}
                    {exposure && (
                      <span
                        title={exposure.title}
                        className={`rounded px-1.5 py-0.25 text-[9px] font-normal ${badgeClassName(exposure.tone)}`}
                      >
                        {exposure.label}
                      </span>
                    )}
                  </div>
                )}
                <div className="text-[10px] text-muted-foreground font-mono mt-0.5 truncate">
                  {w.nodeId.slice(0, 16)}…{w.addrs[0] ? ` · ${w.addrs[0]}` : ""}
                </div>
                {isConnected && activeTransport && !exposure && (
                  <div className="text-[10px] text-muted-foreground mt-0.5">
                    Connected via {transportLabel(activeTransport)}
                  </div>
                )}
                {showIdleNudge && (
                  <div className="mt-1.5 flex items-center justify-between gap-1.5 rounded bg-amber-500/10 border border-amber-500/30 px-1.5 py-1 text-[10px] text-amber-300">
                    <span>Background worker idle &gt; 1h</span>
                    <button
                      type="button"
                      className="underline font-medium hover:text-amber-200 shrink-0"
                      onClick={() => void stopWorkerWithConfirm(w.nodeId)}
                    >
                      Stop worker
                    </button>
                  </div>
                )}
                {w.unpairedAt && (
                  <div className="text-[10px] text-red-400 mt-0.5">
                    Unpaired by this worker — re-pair with a new code to use it again.
                  </div>
                )}
                {isReconnecting && (
                  <div className="text-[10px] text-amber-400 mt-0.5">
                    Reconnecting…{activeTransport ? ` via ${transportLabel(activeTransport)}` : ""}
                  </div>
                )}
                <div className="mt-1.5 space-y-1">
                  {isConnected || isReconnecting ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="w-full h-7 text-xs"
                      onClick={disconnect}
                    >
                      <Unplug className="h-3 w-3 mr-1.5" />
                      Disconnect
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      className="w-full h-7 text-xs"
                      disabled={isConnecting || route === null}
                      title={
                        route === null
                          ? "This worker can't be reached from here: pair it again with a new code."
                          : undefined
                      }
                      onClick={() => route && handleConnect(w.nodeId, route)}
                    >
                      {isConnecting ? (
                        <Loader2 className="h-3 w-3 mr-1.5 animate-spin" />
                      ) : (
                        <Plug className="h-3 w-3 mr-1.5" />
                      )}
                      {isConnecting ? "Connecting…" : "Connect"}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="h-px bg-border" />

      {!showPairForm ? (
        <Button
          size="sm"
          variant="outline"
          className="w-full h-7 text-xs"
          onClick={() => setShowPairForm(true)}
        >
          Pair a new worker
        </Button>
      ) : (
        <PairWorkerForm
          onPaired={() => setShowPairForm(false)}
          onCancel={() => setShowPairForm(false)}
          showCancel={pairedWorkers.length > 0}
        />
      )}

      {deviceId && (
        <p className="text-[9px] text-muted-foreground/70 font-mono truncate pt-1">
          This device: {deviceId.slice(0, 16)}…
        </p>
      )}
    </div>
  );
}
