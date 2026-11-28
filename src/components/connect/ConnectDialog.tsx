/**
 * The Connect window (design §4.2, docs/plans/2026-10-04-connect-window-design.md)
 * — a full-window overlay listing every paired worker and the jobs on it,
 * opened from the Connect panel, a "Run again"/"Open in Connect" action on a
 * RemoteRunCard, or a job-finished toast's "Open" action.
 *
 * The worker picked here is LOCAL to this window: it never touches
 * `connectStore`'s `selectedWorkerId` (the app's actual training/inference
 * backend, owned by `BackendPicker`) — browsing another worker's jobs/info
 * must not change what a running Training/Inference panel talks to.
 *
 * On close, idle (non-selected, no-active-job) managed connections opened
 * just to populate this window are released (`releaseIdleConnections`) —
 * otherwise browsing every paired worker here would leave all of them
 * connected indefinitely.
 *
 * The header's Refresh re-fetches every worker's info and bumps
 * `refreshToken`, which the open tab watches to re-fetch its own data now
 * rather than on its next poll.
 *
 * The sidebar splits into Paired workers (top) and the picked worker's queue
 * (`SidebarQueue`), each scrolling on its own. A queue card's click switches
 * to the Jobs tab and scrolls to that run; a Stop Early / Cancel run from the
 * queue bumps `refreshToken` so the Jobs tab catches up right away.
 */
import { useEffect, useRef, useState } from "react";
import { BookOpen, RefreshCw, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useDocsUrl } from "@/lib/docsUrl";
import { openExternal } from "@/lib/openExternal";
import { useConnectStore } from "@/stores/connectStore";
import { remoteComputeDocsUrl, WorkerQuickStart } from "./PairWorkerForm";
import { WorkerList } from "./WorkerList";
import { WorkerJobs } from "./WorkerJobs";
import { WorkerDataAccess } from "./WorkerDataAccess";
import { SidebarQueue } from "./SidebarQueue";
import { WorkerDevicesButton } from "./WorkerDevices";
import { forgetWorkerWithConfirm } from "./forgetWorker";

export interface ConnectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

type WorkerTab = "jobs" | "data";

export function ConnectDialog({ open, onOpenChange }: ConnectDialogProps) {
  const docsUrl = useDocsUrl();
  const docsHref = remoteComputeDocsUrl(docsUrl);
  const pairedWorkers = useConnectStore((s) => s.pairedWorkers);
  const activeSelectedWorkerId = useConnectStore((s) => s.selectedWorkerId);
  const refreshWorkerInfo = useConnectStore((s) => s.refreshWorkerInfo);
  const releaseIdleConnections = useConnectStore((s) => s.releaseIdleConnections);
  const pruneOfflineEphemeralWorkers = useConnectStore((s) => s.pruneOfflineEphemeralWorkers);

  const [pickedWorkerId, setPickedWorkerId] = useState<string | null>(null);
  const [tab, setTab] = useState<WorkerTab>("jobs");
  const [refreshToken, setRefreshToken] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [focusRun, setFocusRun] = useState<{ key: string; nonce: number } | null>(null);

  // Refresh every paired worker's info in parallel each time the window
  // opens, so cards show live specs/busy state right away rather than only
  // once each one is individually selected.
  useEffect(() => {
    if (!open) return;
    pruneOfflineEphemeralWorkers();
    for (const w of useConnectStore.getState().pairedWorkers) void refreshWorkerInfo(w.nodeId);
    // Deliberately runs once per open, not on every pairedWorkers change —
    // a worker paired WHILE the window is already open gets refreshed when
    // its own card first renders (WorkerList selects it).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Default to the app's current backend worker (the common case: opening
  // from a running job's "Open in Connect"/finish toast) if it's paired,
  // else the first paired worker — and re-pick if the current pick was
  // forgotten while the window was open.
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
      await Promise.all(pairedWorkers.map((w) => refreshWorkerInfo(w.nodeId)));
    } finally {
      setRefreshing(false);
    }
  };

  const handleOpenChange = (next: boolean) => {
    if (!next) releaseIdleConnections();
    onOpenChange(next);
  };

  const pickedWorker = pairedWorkers.find((w) => w.nodeId === pickedWorkerId) ?? null;

  // Re-pairing an unpaired worker: reload its panes now rather than leaving
  // the "unpaired" errors up until the next poll.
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
        <div className="flex items-center gap-2 px-6 py-2.5 border-b shrink-0">
          <DialogTitle className="text-sm font-semibold text-foreground">Connect</DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground mt-0">
            Your workers and the jobs on them
          </DialogDescription>
          <div className="ml-auto flex items-center gap-1">
            <Button
              variant="ghost"
              size="xs"
              className="text-xs"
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
          </div>
          <DialogClose asChild>
            <Button variant="ghost" size="icon-xs" aria-label="Close">
              <X className="h-4 w-4" />
            </Button>
          </DialogClose>
        </div>

        <div className="flex flex-1 min-h-0">
          <div className="w-[320px] shrink-0 border-r flex flex-col overflow-hidden">
            {/* Paired workers takes the top ~45%, so the queue starts near the middle. */}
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
                <div className="flex items-center gap-3 px-4 py-2 border-b shrink-0">
                  <span className="text-sm font-semibold truncate">{pickedWorker.label}</span>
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
                  Pair a worker to see its jobs here.
                </p>
                <WorkerQuickStart enableInvite className="w-full max-w-md" />
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
