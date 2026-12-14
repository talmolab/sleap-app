/**
 * The Connect window (design §4.2) — a full-window overlay listing every
 * paired worker and the jobs on it.
 */
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, BookOpen, Laptop, Power, RefreshCw, Server, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useDocsUrl } from "@/lib/docsUrl";
import { openExternal } from "@/lib/openExternal";
import { isTauri } from "@/platform/index";
import { useAppStore } from "@/stores/appStore";
import { useConnectStore } from "@/stores/connectStore";
import { isManagedWorkerActive, useManagedWorkerStore } from "@/stores/managedWorkerStore";
import { AddWorkerDialog } from "./AddWorkerDialog";
import { remoteComputeDocsUrl } from "./PairWorkerForm";
import { ShareComputerSection } from "./ShareComputerSection";
import { WorkerList } from "./WorkerList";
import { WorkerJobs } from "./WorkerJobs";
import { WorkerDataAccess } from "./WorkerDataAccess";
import { SidebarQueue } from "./SidebarQueue";
import { WorkerDevicesButton } from "./WorkerDevices";
import { forgetWorkerWithConfirm, stopWorkerWithConfirm } from "./forgetWorker";
import {
  badgeClassName,
  isIdleBackgroundNudgeDue,
  workerExposureBadge,
  workerLifecycleBadge,
} from "./workerBadges";

export interface ConnectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

type WorkerTab = "jobs" | "data";

export function ConnectDialog({ open, onOpenChange }: ConnectDialogProps) {
  const docsUrl = useDocsUrl();
  const docsHref = remoteComputeDocsUrl(docsUrl);
  const pairedWorkers = useConnectStore((s) => s.pairedWorkers);
  const connections = useConnectStore((s) => s.connections);
  const connectionPaths = useConnectStore((s) => s.connectionPaths);
  const workerInfo = useConnectStore((s) => s.workerInfo);
  const trackedJobs = useConnectStore((s) => s.trackedJobs);
  const activeSelectedWorkerId = useConnectStore((s) => s.selectedWorkerId);
  const refreshWorkerInfo = useConnectStore((s) => s.refreshWorkerInfo);
  const releaseIdleConnections = useConnectStore((s) => s.releaseIdleConnections);
  const pruneOfflineEphemeralWorkers = useConnectStore((s) => s.pruneOfflineEphemeralWorkers);

  const connectWindowTab = useAppStore((s) => s.connectWindowTab);
  const setConnectWindowTab = useAppStore((s) => s.setConnectWindowTab);
  const managedStatus = useManagedWorkerStore((s) => s.status);
  const managedActive = isManagedWorkerActive(managedStatus);
  const showingThisComputer = isTauri && connectWindowTab === "this-computer";

  const [pickedWorkerId, setPickedWorkerId] = useState<string | null>(null);
  const [addWorkerOpen, setAddWorkerOpen] = useState(false);
  const [tab, setTab] = useState<WorkerTab>("jobs");
  const [refreshToken, setRefreshToken] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [focusRun, setFocusRun] = useState<{ key: string; nonce: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    pruneOfflineEphemeralWorkers();
    for (const w of useConnectStore.getState().pairedWorkers) void refreshWorkerInfo(w.nodeId);
    if (isTauri) void useManagedWorkerStore.getState().refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (pickedWorkerId && pairedWorkers.some((w) => w.nodeId === pickedWorkerId)) return;
    const fallback = pairedWorkers.some((w) => w.nodeId === activeSelectedWorkerId)
      ? activeSelectedWorkerId
      : (pairedWorkers[0]?.nodeId ?? null);
    setPickedWorkerId(fallback);
  }, [open, pairedWorkers, pickedWorkerId, activeSelectedWorkerId]);

  const handleRefresh = async () => {
    setRefreshing(true);
    setRefreshToken((t) => t + 1);
    try {
      await Promise.all([
        ...pairedWorkers.map((w) => refreshWorkerInfo(w.nodeId)),
        ...(isTauri ? [useManagedWorkerStore.getState().refresh()] : []),
      ]);
    } finally {
      setRefreshing(false);
    }
  };

  const handleOpenChange = (next: boolean) => {
    if (!next) releaseIdleConnections();
    onOpenChange(next);
  };

  const pickedWorker = pairedWorkers.find((w) => w.nodeId === pickedWorkerId) ?? null;
  const pickedInfo = pickedWorker ? workerInfo[pickedWorker.nodeId] : undefined;
  const pickedConn = pickedWorker ? connections[pickedWorker.nodeId] : undefined;
  const pickedPath = pickedWorker ? connectionPaths[pickedWorker.nodeId] : undefined;
  const pickedLifecycle = pickedWorker
    ? workerLifecycleBadge(pickedInfo, pickedWorker.ephemeral)
    : null;
  const pickedExposure =
    pickedWorker && pickedConn?.status === "connected"
      ? workerExposureBadge(pickedInfo, pickedConn.route, pickedPath)
      : null;
  const canRemoteStop =
    !!pickedWorker &&
    !pickedWorker.unpairedAt &&
    pickedInfo?.lifecycle?.remoteStopAllowed === true;
  const pickedHasActiveJobs = pickedWorker
    ? trackedJobs.some((j) => j.workerId === pickedWorker.nodeId && j.state === "active")
    : false;
  const showIdleNudge =
    !!pickedWorker &&
    pickedConn?.status === "connected" &&
    isIdleBackgroundNudgeDue(pickedInfo, pickedHasActiveJobs);

  const pickedUnpairedAt = pickedWorker?.unpairedAt;
  const prevUnpairedAt = useRef(pickedUnpairedAt);
  useEffect(() => {
    if (prevUnpairedAt.current && !pickedUnpairedAt) setRefreshToken((t) => t + 1);
    prevUnpairedAt.current = pickedUnpairedAt;
  }, [pickedUnpairedAt]);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="w-[92vw] h-[90vh] min-w-[640px] min-h-[480px] max-w-[96vw] sm:max-w-[96vw] max-h-[94vh] resize overflow-hidden p-0 inset-0 translate-x-0 translate-y-0 m-auto flex flex-col"
      >
        {/* Three columns so the tabs sit in the true middle of the window. */}
        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 px-6 py-2.5 border-b shrink-0">
          <div className="flex min-w-0 items-center gap-2">
            <DialogTitle className="text-sm font-semibold text-foreground">Connect</DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground mt-0 truncate">
              Your workers and the jobs on them
            </DialogDescription>
          </div>
          {isTauri ? (
            <Tabs
              value={connectWindowTab}
              onValueChange={(v) => setConnectWindowTab(v as "workers" | "this-computer")}
            >
              <TabsList className="h-7">
                <TabsTrigger value="workers" className="text-xs h-6 px-2.5 gap-1.5">
                  <Server className="h-3 w-3" />
                  Access Workers
                </TabsTrigger>
                <TabsTrigger
                  value="this-computer"
                  data-testid="connect-tab-this-computer"
                  className="text-xs h-6 px-2.5 gap-1.5"
                >
                  <Laptop className="h-3 w-3" />
                  Share this computer
                  {managedActive && (
                    <span
                      className="h-1.5 w-1.5 rounded-full bg-emerald-400"
                      aria-label="Sharing active"
                    />
                  )}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          ) : (
            <span />
          )}
          <div className="flex items-center justify-self-end gap-1">
            <Button variant="ghost" size="xs" className="text-xs" asChild>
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
                <BookOpen className="h-3.5 w-3.5" />
                Docs
              </a>
            </Button>
            <Button
              variant="ghost"
              size="xs"
              className="text-xs"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              <RefreshCw className={refreshing ? "animate-spin" : undefined} />
              Refresh
            </Button>
            <DialogClose asChild>
              <Button variant="ghost" size="icon-xs" aria-label="Close">
                <X className="h-4 w-4" />
              </Button>
            </DialogClose>
          </div>
        </div>

        {showingThisComputer ? (
          <div className="flex-1 min-h-0 overflow-y-auto p-6">
            <div className="mx-auto max-w-2xl">
              <ShareComputerSection />
            </div>
          </div>
        ) : (
        <div className="flex flex-1 min-h-0">
          <div className="w-[320px] shrink-0 border-r flex flex-col overflow-hidden">
            <div className="h-[45%] shrink-0 overflow-y-auto">
              <WorkerList selectedId={pickedWorkerId} onSelect={setPickedWorkerId} />
            </div>
            {pickedWorker && (
              <div className="flex-1 min-h-0 border-t">
                <SidebarQueue
                  workerId={pickedWorker.nodeId}
                  workerLabel={pickedWorker.label}
                  refreshToken={refreshToken}
                  onChanged={() => setRefreshToken((t) => t + 1)}
                  onOpenRun={(key) => {
                    setTab("jobs");
                    setFocusRun((f) => ({ key, nonce: (f?.nonce ?? 0) + 1 }));
                  }}
                />
              </div>
            )}
          </div>

          <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
            {pickedWorker ? (
              <>
                <div className="flex items-center gap-2.5 px-4 py-2 border-b shrink-0 flex-wrap">
                  <span className="text-sm font-semibold truncate">{pickedWorker.label}</span>
                  {pickedLifecycle && (
                    <span
                      title={pickedLifecycle.title}
                      className={`rounded px-1.5 py-0.5 text-[10px] ${badgeClassName(pickedLifecycle.tone)}`}
                    >
                      {pickedLifecycle.label}
                    </span>
                  )}
                  {pickedExposure && (
                    <span
                      title={pickedExposure.title}
                      className={`rounded px-1.5 py-0.5 text-[10px] ${badgeClassName(pickedExposure.tone)}`}
                    >
                      {pickedExposure.label}
                    </span>
                  )}
                  <Tabs value={tab} onValueChange={(v) => setTab(v as WorkerTab)}>
                    <TabsList>
                      <TabsTrigger value="jobs" className="text-xs">
                        Jobs
                      </TabsTrigger>
                      <TabsTrigger value="data" className="text-xs">
                        Data access
                      </TabsTrigger>
                    </TabsList>
                  </Tabs>
                  <WorkerDevicesButton
                    workerId={pickedWorker.nodeId}
                    workerLabel={pickedWorker.label}
                    refreshToken={refreshToken}
                  />
                  {canRemoteStop && (
                    <Button
                      variant="ghost"
                      size="xs"
                      className="h-7 text-xs text-muted-foreground hover:text-amber-400"
                      title="Shut down the sleap-connect worker process on this machine"
                      onClick={() => void stopWorkerWithConfirm(pickedWorker.nodeId)}
                    >
                      <Power className="h-3.5 w-3.5" />
                      Stop worker
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="xs"
                    className="h-7 text-xs text-muted-foreground hover:text-red-400"
                    title="Remove this worker from the app and unpair this device there"
                    onClick={() => void forgetWorkerWithConfirm(pickedWorker.nodeId)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Forget
                  </Button>
                </div>

                {showIdleNudge && (
                  <div
                    data-testid="idle-background-nudge"
                    className="flex items-center gap-2 px-4 py-1.5 bg-amber-500/10 border-b border-amber-500/30 text-xs text-amber-200 shrink-0"
                  >
                    <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0" />
                    <span>
                      <strong>{pickedWorker.label}</strong> has been sitting idle in background mode
                      for over an hour.
                    </span>
                    <Button
                      size="xs"
                      variant="outline"
                      className="ml-auto h-6 text-[11px] border-amber-500/40 text-amber-200 hover:bg-amber-500/20"
                      onClick={() => void stopWorkerWithConfirm(pickedWorker.nodeId)}
                    >
                      Stop worker
                    </Button>
                  </div>
                )}

                <div className="flex-1 min-h-0 overflow-y-auto p-4">
                  {tab === "jobs" ? (
                    <WorkerJobs
                      workerId={pickedWorker.nodeId}
                      workerLabel={pickedWorker.label}
                      refreshToken={refreshToken}
                      focusRun={focusRun}
                    />
                  ) : (
                    <WorkerDataAccess workerId={pickedWorker.nodeId} refreshToken={refreshToken} />
                  )}
                </div>
              </>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
                <p className="text-xs text-muted-foreground">
                  Add a worker to see its jobs here.
                </p>
                <Button size="sm" className="h-8 text-xs" onClick={() => setAddWorkerOpen(true)}>
                  + Add Worker
                </Button>
                <AddWorkerDialog open={addWorkerOpen} onOpenChange={setAddWorkerOpen} />
              </div>
            )}
          </div>
        </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
