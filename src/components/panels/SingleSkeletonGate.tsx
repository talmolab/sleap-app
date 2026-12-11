/**
 * Panel gate for workflows that still need exactly one skeleton (training,
 * inference, Label QC). On a project that really uses several DIFFERENT
 * skeletons it shows a clear "not supported yet" message instead of the panel,
 * so none of the panel's single-skeleton code (`labels.skeletons[0]`, the active
 * skeleton's nodes) runs and silently picks the wrong skeleton.
 *
 * Identical duplicate skeletons (old files, merges) don't count: those projects
 * see the panel exactly as before. A job that's already running (or finished
 * and still showing its results) stays visible with a note on top — only
 * starting a NEW run is refused (the stores guard that too).
 */

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { saveSlpToBytes, type Labels, type Skeleton } from "@talmolab/sleap-io.js";
import { useAppStore } from "../../stores/appStore";
import { distinctSkeletonCount, multiSkeletonMessage } from "@/lib/multiSkeleton";
import {
  exportSkeletonTag,
  exportableSkeletons,
  labelsToExport,
} from "@/lib/exportSkeletonChoice";
import { skeletonLabel, skeletonsInUse } from "@/lib/multiSkeletonInference";
import { saveBytesFile } from "@/commands/fileCommands";
import { toast } from "@/lib/notify";
import { Button } from "@/components/ui/button";

/** `<project>.<skeleton>.slp` for a one-skeleton copy. */
export function skeletonCopyName(filename: string | null, skeleton: Skeleton, skeletons: readonly Skeleton[]): string {
  const base = (filename ?? "labels").replace(/^.*[\\/]/, "").replace(/(\.pkg)?\.slp$/i, "");
  return `${base}.${exportSkeletonTag(skeleton, skeletons)}.slp`;
}

/**
 * Save a copy of the project with only `skeleton`'s instances (videos,
 * tracks and suggestions kept), to train that skeleton in its own project.
 */
export async function saveSkeletonCopy(
  labels: Labels,
  skeleton: Skeleton,
  filename: string | null,
): Promise<string | null> {
  try {
    const bytes = await saveSlpToBytes(labelsToExport(labels, skeleton));
    const saved = await saveBytesFile(bytes, skeletonCopyName(filename, skeleton, labels.skeletons), {
      name: "SLEAP Labels",
      ext: "slp",
    });
    if (saved) {
      toast.success(`Saved a “${skeletonLabel(skeleton, labels.skeletons)}” copy`, {
        description: `${saved} — open it to train this skeleton.`,
      });
    }
    return saved;
  } catch (err) {
    toast.error("Couldn't save the copy", {
      description: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * What to do about it: unused skeletons to remove, and one-skeleton copies
 * to train from (sleap-nn trains one skeleton per model).
 */
function GateActions({ feature }: { feature: string }) {
  const labels = useAppStore((s) => s.labels);
  const filename = useAppStore((s) => s.filename);
  const [busy, setBusy] = useState(false);
  if (!labels) return null;
  const used = skeletonsInUse(labels);
  const unused = labels.skeletons.filter((sk) => !used.includes(sk));
  const trainable = exportableSkeletons(labels);
  const count = (sk: Skeleton) => {
    let n = 0;
    for (const lf of labels.labeledFrames) for (const i of lf.instances) if (i.skeleton === sk) n++;
    return n;
  };
  return (
    <div className="space-y-2 pt-1" data-testid="multi-skeleton-gate-actions">
      <ul className="text-muted-foreground">
        {labels.skeletons.map((sk, i) => {
          const n = count(sk);
          return (
            <li key={i}>
              <span className="text-foreground">{skeletonLabel(sk, labels.skeletons)}</span>
              {" — "}
              {n > 0 ? `${n} instance${n === 1 ? "" : "s"}` : "no instances"}
            </li>
          );
        })}
      </ul>
      {unused.length > 0 && (
        <div className="space-y-1">
          <p className="text-muted-foreground">
            {unused.length === 1 ? "A skeleton isn't" : `${unused.length} skeletons aren't`} used by
            any instance. Removing {unused.length === 1 ? "it" : "them"} in the Skeleton panel may
            leave one skeleton.
          </p>
          <Button
            size="xs"
            variant="subtle"
            onClick={() => useAppStore.getState().openPanel("skeleton")}
          >
            Open Skeleton panel
          </Button>
        </div>
      )}
      {trainable.length > 1 && (
        <div className="space-y-1">
          <p className="text-muted-foreground">
            To use {feature} now, save a copy with one skeleton and open it there. Inference in
            this project runs each skeleton&apos;s model.
          </p>
          <div className="flex flex-wrap gap-1">
            {trainable.map((sk, i) => (
              <Button
                key={i}
                size="xs"
                variant="subtle"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await saveSkeletonCopy(labels, sk, filename);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Save “{skeletonLabel(sk, labels.skeletons)}” only…
              </Button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function SingleSkeletonGate({
  feature,
  configRequest,
  busy = false,
  children,
}: {
  /** Feature name for the message, e.g. "Training". */
  feature: string;
  /** Menu "open with full configuration" request this panel would consume. */
  configRequest?: "training" | "inference";
  /** A job is running or showing results: keep the panel mounted. */
  busy?: boolean;
  children: ReactNode;
}) {
  const labels = useAppStore((s) => s.labels);
  const active = useAppStore((s) => s.skeleton);
  // Instances' skeletons change on edits (editSeq) and undo (overlayVersion);
  // the skeleton list on Add/undo. Recount only then, not on every store tick.
  const editSeq = useAppStore((s) => s.editSeq);
  const overlayVersion = useAppStore((s) => s.overlayVersion);
  const skeletonObjects = useAppStore((s) => s.labels?.skeletons.length ?? 0);
  const distinct = useMemo(
    () => distinctSkeletonCount(labels, active),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [labels, active, editSeq, overlayVersion, skeletonObjects]
  );
  const multi = distinct > 1;
  const pendingRequest = useAppStore((s) => s.configDialogRequest);

  // The menu's "Training…/Inference…" asks this panel to open its config
  // window; while gated, drop that request so it doesn't fire later.
  useEffect(() => {
    if (multi && !busy && configRequest && pendingRequest === configRequest) {
      useAppStore.getState().set("configDialogRequest", null);
    }
  }, [multi, busy, configRequest, pendingRequest]);

  if (!multi) return <>{children}</>;
  if (busy) {
    return (
      <div className="flex flex-col h-full min-h-0">
        <p
          className="px-2 py-1.5 text-[11px] text-amber-500 border-b border-border"
          data-testid="multi-skeleton-busy-note"
        >
          {multiSkeletonMessage(feature)} This job keeps running; new runs are
          disabled.
        </p>
        <div className="flex-1 min-h-0">{children}</div>
      </div>
    );
  }
  return (
    <div className="p-3 text-xs space-y-1.5" data-testid="multi-skeleton-gate">
      <p className="font-medium text-foreground">{multiSkeletonMessage(feature)}</p>
      <p className="text-muted-foreground">
        This project has {distinct} different skeletons. {feature} currently
        works on projects with one skeleton; per-skeleton support is planned.
      </p>
      <GateActions feature={feature} />
    </div>
  );
}
