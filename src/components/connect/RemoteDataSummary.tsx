/**
 * Upload & video-visibility summary shown under the "Send open project"
 * training-data option in TrainingPanel. Runs `checkVideoVisibility` against
 * external project videos (debounced, stale results ignored), recognizes
 * embedded `.pkg.slp` package videos without treating them as missing files,
 * and clearly reports what will be uploaded and how the selected post-training
 * inference target will run on the worker.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RemoteFileBrowser } from "@/components/dialogs/RemoteFileBrowser";
import { useAppStore } from "@/stores/appStore";
import { useConnectStore } from "@/stores/connectStore";
import { useSleapShareStore } from "@/stores/sleapShareStore";
import { POST_TRAINING_TARGET_OPTIONS } from "@/lib/postTrainingTarget";
import { projectFileIsFormat3 } from "@/lib/jobLabelsFile";
import { canUseRemoteLabelsUrl } from "@/lib/remoteLabelsUrl";
import { MIN_SLEAP_NN_SLP3_VERSION, sleapNnSupportsSlp3 } from "@/lib/sleapNnVersion";
import { isSettledRelayedConnection } from "@/lib/protocolV1/relayGuard";
import {
  checkVideoVisibility,
  inferRuleFromLocate,
  projectEmbeddedIndices,
  projectVideoPaths,
  type VideoVisibility,
} from "@/lib/remoteVisibility";
import type { PathMapping } from "@/lib/pathMappings";
import type { Labels } from "@/types";

const DEFAULT_DEBOUNCE_MS = 300;
const EMPTY_RULES: PathMapping[] = [];
const EMPTY_MOUNTS: string[] = [];
const MAX_HIDDEN_SHOWN = 3;

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** File extension (with dot), lowercased, or `undefined` if none — used to
 * scope the Locate file browser to the same kind of file as the missing video. */
function extOf(path: string): string | undefined {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : undefined;
}

/** Human label for a post-training inference target value (e.g. `"suggestions"` → `"Suggested frames"`). */
export function postTrainingTargetLabel(target: string | undefined): string {
  if (!target) return "Post-training inference";
  return POST_TRAINING_TARGET_OPTIONS.find((o) => o.value === target)?.label ?? target;
}

const EMBEDDED_ONLY_TARGETS = new Set(["suggestions", "user_labeled", "predicted"]);

/**
 * Plain-language summary of what post-training inference will cover given
 * per-video visibility/embedding and the chosen inference target.
 * Shared with HiddenVideosDialog so both surfaces describe coverage identically.
 */
export function describeVisibilityOutcome(
  visibility: VideoVisibility[],
  inferenceTarget?: string,
  workerLabel = "the worker",
): string {
  if (inferenceTarget === "nothing") {
    return "Post-training inference: skipped (set to Nothing).";
  }

  const targetName = inferenceTarget ? postTrainingTargetLabel(inferenceTarget) : null;
  const prefix = targetName ? `Post-training inference (${targetName})` : "Post-training inference";

  const total = visibility.length;
  const embeddedCount = visibility.filter((v) => v.embedded).length;
  const visibleExternal = visibility.filter((v) => v.visible && !v.embedded).length;
  const missingExternal = visibility.filter((v) => !v.visible && !v.embedded).length;

  // All videos are embedded inside a package file (.pkg.slp).
  if (total > 0 && embeddedCount === total) {
    if (!inferenceTarget || EMBEDDED_ONLY_TARGETS.has(inferenceTarget)) {
      return `${prefix}: runs on embedded package frames.`;
    }
    return `${prefix}: runs on frames embedded in the package (unembedded video frames aren't included).`;
  }

  // Every video is covered (all external visible, or mix of visible external + embedded).
  if (missingExternal === 0) {
    if (embeddedCount > 0) {
      return `${prefix}: runs on ${visibleExternal} worker video${visibleExternal === 1 ? "" : "s"} + ${embeddedCount} embedded package video${embeddedCount === 1 ? "" : "s"}.`;
    }
    return `${prefix}: runs on ${workerLabel} across all ${total} video${total === 1 ? "" : "s"}.`;
  }

  // Some or all external videos are missing on the worker.
  if (inferenceTarget === "user_labeled") {
    return `${prefix}: runs on uploaded labeled frames.`;
  }

  const coveredCount = visibleExternal + embeddedCount;
  if (coveredCount === 0) {
    if (inferenceTarget === "suggestions") {
      return `${prefix}: skipped for missing videos unless suggested frames are included in the upload, or videos are located on ${workerLabel}.`;
    }
    return `${prefix}: skipped — locate the videos on ${workerLabel} to run inference on unembedded frames.`;
  }

  return `${prefix}: runs on ${coveredCount} of ${total} videos (${missingExternal} missing on ${workerLabel}).`;
}

/** One-line description of what will actually be uploaded to the worker. */
function describeUploadPayload(
  visibility: VideoVisibility[],
  workerLabel: string,
): { summary: string; allReady: boolean } {
  const total = visibility.length;
  const embeddedCount = visibility.filter((v) => v.embedded).length;
  const visibleExternal = visibility.filter((v) => v.visible && !v.embedded).length;
  const missingExternal = visibility.filter((v) => !v.visible && !v.embedded).length;
  const externalTotal = total - embeddedCount;

  if (total === 0) {
    return { summary: "↑ Uploads project labels (.slp)", allReady: true };
  }
  if (embeddedCount === total) {
    return {
      summary: `↑ Uploads package (labels + embedded frames across ${embeddedCount} video${embeddedCount === 1 ? "" : "s"})`,
      allReady: true,
    };
  }
  if (missingExternal === 0) {
    if (embeddedCount > 0) {
      return {
        summary: `↑ Uploads labels + ${embeddedCount} embedded video${embeddedCount === 1 ? "" : "s"} · reads ${visibleExternal}/${externalTotal} on ${workerLabel}`,
        allReady: true,
      };
    }
    return {
      summary: `↑ Uploads labels only (.slp) · reads ${visibleExternal}/${externalTotal} video${externalTotal === 1 ? "" : "s"} on ${workerLabel}`,
      allReady: true,
    };
  }
  if (embeddedCount > 0) {
    return {
      summary: `↑ Uploads labels, ${embeddedCount} embedded video${embeddedCount === 1 ? "" : "s"}, + labeled frames for ${missingExternal} missing`,
      allReady: false,
    };
  }
  return {
    summary: `↑ Uploads labels + labeled frames for ${missingExternal} missing video${missingExternal === 1 ? "" : "s"}`,
    allReady: false,
  };
}

export interface RemoteDataSummaryProps {
  workerId: string | null;
  labels: Labels | null;
  /** Currently selected Post-Training Inference Target (e.g. `"suggestions"`, `"nothing"`). */
  inferenceTarget?: string;
  /** Lifts the latest result to the panel (null while unknown/still checking) so Start can use it. */
  onResult: (visibility: VideoVisibility[] | null) => void;
  /** Optional action to switch the parent panel to "Use copies on worker". */
  onUseWorkerFiles?: () => void;
  /** Overridable for tests; defaults to the real `checkVideoVisibility`. */
  checkFn?: typeof checkVideoVisibility;
  /** Debounce delay in ms; tests pass 0 for an immediate check. */
  debounceMs?: number;
}

export function RemoteDataSummary({
  workerId,
  labels,
  inferenceTarget,
  onResult,
  onUseWorkerFiles,
  checkFn = checkVideoVisibility,
  debounceMs = DEFAULT_DEBOUNCE_MS,
}: RemoteDataSummaryProps) {
  const pairedWorkers = useConnectStore((s) => s.pairedWorkers);
  const workerInfo = useConnectStore((s) => (workerId ? s.workerInfo[workerId] : undefined));
  const connectionStatus = useConnectStore((s) => s.connectionStatus);
  const activeTransport = useConnectStore((s) => s.activeTransport);
  const workerConn = useConnectStore((s) => (workerId ? s.connections[workerId] : undefined));
  const workerPath = useConnectStore((s) => (workerId ? s.connectionPaths[workerId] : undefined));
  const connectedMounts = useConnectStore((s) => s.workerMounts);
  const statWorkerPath = useConnectStore((s) => s.statWorkerPath);
  const addPathRule = useConnectStore((s) => s.addPathRule);
  const activeRemoteUrl = useSleapShareStore((s) => s.activeRemoteUrl);
  const activeRemoteHeaders = useSleapShareStore((s) => s.activeRemoteHeaders);
  const setUploadToShareDialogOpen = useSleapShareStore((s) => s.setUploadToShareDialogOpen);
  const hasChanges = useAppStore((s) => s.hasChanges);

  const worker = workerId ? pairedWorkers.find((w) => w.nodeId === workerId) : undefined;
  const rules = worker?.pathRules ?? EMPTY_RULES;
  const mounts = useMemo(
    () => (connectionStatus === "connected" ? connectedMounts.map((m) => m.path) : EMPTY_MOUNTS),
    [connectionStatus, connectedMounts],
  );
  const videoPaths = useMemo(() => (labels ? projectVideoPaths(labels) : []), [labels]);
  const embeddedIndices = useMemo(() => (labels ? projectEmbeddedIndices(labels) : new Set<number>()), [labels]);

  const [result, setResult] = useState<VideoVisibility[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [locateFor, setLocateFor] = useState<VideoVisibility | null>(null);
  const requestRef = useRef(0);
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;

  useEffect(() => {
    if (!workerId) {
      setResult(null);
      setChecking(false);
      onResultRef.current(null);
      return;
    }
    const myRequest = ++requestRef.current;
    setChecking(true);
    const timer = setTimeout(() => {
      void checkFn(videoPaths, {
        rules,
        mounts,
        embeddedIndices,
        stat: (p) => statWorkerPath(p),
      }).then((v) => {
        if (requestRef.current !== myRequest) return; // a newer check superseded this one
        setResult(v);
        setChecking(false);
        onResultRef.current(v);
      });
    }, debounceMs);
    return () => clearTimeout(timer);
  }, [workerId, rules, mounts, videoPaths, embeddedIndices, checkFn, debounceMs, statWorkerPath]);

  if (!workerId || !labels) return null;

  const workerLabel = worker?.label ?? "worker";
  const embeddedCount = result?.filter((v) => v.embedded).length ?? 0;
  const external = result?.filter((v) => !v.embedded) ?? [];
  const missingExternal = external.filter((v) => !v.visible);
  const visibleExternalCount = external.length - missingExternal.length;
  const shown = missingExternal.slice(0, MAX_HIDDEN_SHOWN);
  const notShared = external.filter((v) => v.visible && v.shared === false).length;
  const isPurePackage = !!result && result.length > 0 && embeddedCount === result.length;
  const urlDecision = result
    ? canUseRemoteLabelsUrl({
        activeRemoteUrl,
        activeRemoteHeaders,
        hasChanges,
        workerFeatures: workerInfo?.features,
        visibility: result,
        workerCantReadSlp3:
          projectFileIsFormat3(labels) && !sleapNnSupportsSlp3(workerInfo?.sleapNnVersion),
      })
    : null;
  const effectiveRoute = workerConn?.route ?? activeTransport;
  const relayedNotice =
    !urlDecision?.eligible &&
    isSettledRelayedConnection(effectiveRoute, workerPath) &&
    (isPurePackage || missingExternal.length > 0);
  const uploadInfo = result
    ? urlDecision?.eligible
      ? {
          summary: `↓ ${workerLabel} downloads directly from ${urlDecision.displayLabel} (${embeddedCount} embedded video${embeddedCount === 1 ? "" : "s"}, no browser upload)`,
          allReady: true,
        }
      : describeUploadPayload(result, workerLabel)
    : null;

  return (
    <div className="rounded-md border border-border bg-muted/30 p-2 space-y-1.5 text-[10px]">
      <div className="flex items-start gap-1.5">
        {checking && <Loader2 className="h-3 w-3 animate-spin shrink-0 mt-0.5 text-muted-foreground" />}
        {uploadInfo ? (
          <span className={uploadInfo.allReady ? "text-green-400" : "text-foreground"}>
            {uploadInfo.summary}
          </span>
        ) : (
          <span className="text-muted-foreground">Checking videos on {workerLabel}…</span>
        )}
      </div>

      {result && external.length > 0 && missingExternal.length > 0 && (
        <div className="text-muted-foreground">
          {visibleExternalCount}/{external.length} external video{external.length === 1 ? "" : "s"} found on {workerLabel}
          {embeddedCount > 0 ? ` · ${embeddedCount} embedded in package` : ""}
        </div>
      )}

      {notShared > 0 && (
        <p className="text-muted-foreground">
          {notShared === 1 ? "1 video is" : `${notShared} videos are`} outside the worker&apos;s shared
          folders: training can read {notShared === 1 ? "it" : "them"}, but you can&apos;t browse there.
        </p>
      )}

      {shown.length > 0 && (
        <div className="space-y-1">
          <div className="space-y-0.5">
            {shown.map((v) => (
              <div key={v.index} className="truncate font-mono text-muted-foreground">
                {basename(v.local)}
              </div>
            ))}
            {missingExternal.length > MAX_HIDDEN_SHOWN && (
              <p className="text-muted-foreground">and {missingExternal.length - MAX_HIDDEN_SHOWN} more</p>
            )}
          </div>
          <Button
            variant="link"
            size="xs"
            className="h-5 px-0 text-[10px]"
            onClick={() => setLocateFor(missingExternal[0])}
          >
            {missingExternal.length === 1
              ? `Locate on ${workerLabel}…`
              : `Locate videos on ${workerLabel}…`}
          </Button>
        </div>
      )}

      {result && (
        <p className="text-muted-foreground">
          {describeVisibilityOutcome(result, inferenceTarget, workerLabel)}
        </p>
      )}

      {urlDecision?.eligible && (
        <p className="text-muted-foreground">
          Cached on {workerLabel} after the first download so multi-model and repeat runs start immediately.
        </p>
      )}

      {isPurePackage && urlDecision && !urlDecision.eligible && urlDecision.reason === "private-auth" && (
        <p className="text-muted-foreground">
          Private SLEAP Share dataset — uploads from here instead of sending your slp.sh credentials
          to {workerLabel}. Or choose <strong>Use copies on {workerLabel}</strong> above.
        </p>
      )}

      {isPurePackage && urlDecision && !urlDecision.eligible && urlDecision.reason === "unsaved-edits" && (
        <p className="text-muted-foreground">
          Unsaved edits — uploads from here instead of downloading directly from {urlDecision.displayLabel}.
        </p>
      )}

      {isPurePackage && urlDecision && !urlDecision.eligible && urlDecision.reason === "worker-unsupported" && (
        <p className="text-muted-foreground">
          Update sleap-connect on {workerLabel} to download directly from {urlDecision.displayLabel}, or choose{" "}
          <strong>Use copies on {workerLabel}</strong> above.
        </p>
      )}

      {isPurePackage && urlDecision && !urlDecision.eligible && urlDecision.reason === "worker-slp3" && (
        <p className="text-muted-foreground">
          Uploads a 2.x copy from here: reading this SLP 3.0 file directly needs sleap-nn{" "}
          {MIN_SLEAP_NN_SLP3_VERSION} or newer on {workerLabel}.
        </p>
      )}

      {isPurePackage && (!urlDecision || (!urlDecision.eligible && (urlDecision.reason === "no-url" || urlDecision.reason === "unsafe-url" || urlDecision.reason === "host-not-allowed"))) && (
        <p className="text-muted-foreground">
          Already on {workerLabel}? Choose <strong>Use copies on {workerLabel}</strong> above to skip uploading.
        </p>
      )}

      {relayedNotice && (
        <div
          data-testid="remote-data-relayed-notice"
          className="rounded border border-amber-500/35 bg-amber-500/10 p-1.5 text-amber-200 space-y-1"
        >
          <p>
            Connected via relay (slow for large files). Uploads over 5 MB are blocked by default —
            upload to <strong>SLEAP Share (slp.sh)</strong>, use files on {workerLabel}, or switch
            to an SSH tunnel (<code className="font-mono">--local-only</code>).
          </p>
          <div className="flex flex-wrap gap-1">
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="h-5 text-[10px] border-amber-500/40 text-amber-200 hover:bg-amber-500/20"
              onClick={() => setUploadToShareDialogOpen(true)}
            >
              Upload via SLEAP Share…
            </Button>
            {onUseWorkerFiles && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="h-5 text-[10px] border-amber-500/40 text-amber-200 hover:bg-amber-500/20"
                onClick={onUseWorkerFiles}
              >
                Use copies on {workerLabel}
              </Button>
            )}
          </div>
        </div>
      )}

      <RemoteFileBrowser
        open={locateFor !== null}
        onClose={() => setLocateFor(null)}
        onSelect={(workerPath) => {
          // Re-checking happens automatically: adding the rule changes
          // `rules`, a dependency of the debounced check effect above — any
          // sibling video under the same located prefix resolves too.
          if (locateFor && workerId) {
            addPathRule(workerId, inferRuleFromLocate(locateFor.local, workerPath));
          }
          setLocateFor(null);
        }}
        mounts={mounts}
        mode="file"
        fileFilter={locateFor ? extOf(locateFor.local) : undefined}
      />
    </div>
  );
}
