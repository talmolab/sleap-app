/**
 * "Remove unused skeletons" (#99 item 1).
 *
 * - When a project opens with skeletons no instance uses (or identical copies
 *   of a used skeleton), offer to remove them: a toast with "Review…" by
 *   default, or this dialog straight away (dev switch
 *   `?skeletonCleanupOffer=dialog`, for the hand test).
 * - The Skeleton panel header links here too while there's something to remove.
 * - The dialog lists each skeleton with a checkbox (all ticked), says why it
 *   can go, and removes only the ticked ones, in one undoable step. Nothing is
 *   ever removed without this confirmation.
 *
 * A skeleton any instance uses is never listed: several different skeletons
 * (mice + pellets) in one project are intended.
 */

import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import type { Labels, Skeleton } from "@talmolab/sleap-io.js";
import { useAppStore } from "../../stores/appStore";
import { commandContext } from "../../commands/CommandContext";
import { RemoveUnusedSkeletonsCommand } from "../../commands/skeletonCleanupCommands";
import {
  cleanupRemovalCount,
  planSkeletonCleanup,
  shouldOfferCleanupOnOpen,
  type SkeletonCleanupPlan,
} from "@/lib/skeletonCleanup";
import { skeletonDisplayName } from "@/lib/multiSkeleton";
import { devSwitch } from "@/lib/devSwitch";
import { toast } from "@/lib/notify";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";

/**
 * Which skeleton the dialog must not offer: the active one when opened from
 * the Skeleton panel (it may have just been added), none on project open.
 */
interface CleanupDialogState {
  open: boolean;
  keepActive: boolean;
  show: (opts?: { keepActive?: boolean }) => void;
  close: () => void;
}

export const useSkeletonCleanupDialog = create<CleanupDialogState>((set) => ({
  open: false,
  keepActive: true,
  show: (opts) => set({ open: true, keepActive: opts?.keepActive ?? true }),
  close: () => set({ open: false }),
}));

/** How the offer appears when a project opens (dev switch for the hand test). */
export const CLEANUP_OFFER_OPTIONS = ["toast", "dialog"] as const;

function namesList(names: string[], max = 3): string {
  const shown = names.slice(0, max).map((n) => `“${n}”`);
  const more = names.length - shown.length;
  return more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
}

/** The skeletons a plan would remove, as display names. */
export function cleanupNames(plan: SkeletonCleanupPlan, skeletons: readonly Skeleton[]): string[] {
  return [
    ...plan.unused.map((sk) => skeletonDisplayName(sk, skeletons)),
    ...plan.duplicates.map((d) => skeletonDisplayName(d.skeleton, skeletons)),
  ];
}

/** Offer the cleanup once per opened project (labels object). */
const offered = new WeakSet<Labels>();

export function offerSkeletonCleanup(labels: Labels | null): boolean {
  if (!labels || offered.has(labels)) return false;
  offered.add(labels);
  const plan = planSkeletonCleanup(labels, null);
  if (!shouldOfferCleanupOnOpen(plan)) return false;
  const how = devSwitch("skeletonCleanupOffer", CLEANUP_OFFER_OPTIONS);
  if (how === "dialog") {
    useSkeletonCleanupDialog.getState().show({ keepActive: false });
    return true;
  }
  const names = cleanupNames(plan, labels.skeletons);
  const n = names.length;
  const unusedNames = plan.unused.map((sk) => skeletonDisplayName(sk, labels.skeletons));
  const parts: string[] = [];
  if (unusedNames.length) {
    parts.push(
      `No instance uses ${namesList(unusedNames)}.`,
    );
  }
  for (const d of plan.duplicates.slice(0, 2)) {
    parts.push(
      `“${skeletonDisplayName(d.skeleton, labels.skeletons)}” is a copy of “${skeletonDisplayName(d.into, labels.skeletons)}”.`,
    );
  }
  toast.info(`${n} unneeded skeleton${n === 1 ? "" : "s"} in this project`, {
    description: `${parts.join(" ")} Removing ${n === 1 ? "it" : "them"} keeps training and exports from picking the wrong one.`,
    duration: 15000,
    action: {
      label: "Review…",
      onClick: () => useSkeletonCleanupDialog.getState().show({ keepActive: false }),
    },
  });
  return true;
}

export function SkeletonCleanupDialog() {
  const labels = useAppStore((s) => s.labels);
  const active = useAppStore((s) => s.skeleton);
  const editSeq = useAppStore((s) => s.editSeq);
  const overlayVersion = useAppStore((s) => s.overlayVersion);
  const { open, keepActive, close } = useSkeletonCleanupDialog();

  // Offer once when a project opens (a new labels object).
  useEffect(() => {
    if (!labels) return;
    // After the open settles (video, other open-time prompts).
    const id = setTimeout(() => offerSkeletonCleanup(labels), 400);
    return () => clearTimeout(id);
  }, [labels]);

  const plan = useMemo(
    () => (open ? planSkeletonCleanup(labels, keepActive ? active : null) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [open, labels, active, keepActive, editSeq, overlayVersion],
  );
  const candidates = useMemo(
    () => (plan ? [...plan.unused, ...plan.duplicates.map((d) => d.skeleton)] : []),
    [plan],
  );
  const [unticked, setUnticked] = useState<Set<Skeleton>>(new Set());
  useEffect(() => {
    if (open) setUnticked(new Set());
  }, [open]);

  if (!labels) return null;
  const skeletons = labels.skeletons;
  const chosen = candidates.filter((sk) => !unticked.has(sk));
  const toggle = (sk: Skeleton) =>
    setUnticked((prev) => {
      const next = new Set(prev);
      if (next.has(sk)) next.delete(sk);
      else next.add(sk);
      return next;
    });

  const remove = async () => {
    close();
    const n = chosen.length;
    await commandContext.execute(RemoveUnusedSkeletonsCommand, { skeletons: chosen });
    toast.success(`Removed ${n} skeleton${n === 1 ? "" : "s"}`, {
      description: "Undo (⌘Z / Ctrl+Z) brings them back.",
    });
  };

  const nodes = (sk: Skeleton) => `${sk.nodes.length} node${sk.nodes.length === 1 ? "" : "s"}`;
  const kept = skeletons.filter((sk) => !candidates.includes(sk));

  return (
    <Dialog open={open} onOpenChange={(o) => !o && close()}>
      <DialogContent className="sm:max-w-md" data-testid="skeleton-cleanup-dialog">
        <DialogHeader>
          <DialogTitle>Remove unused skeletons?</DialogTitle>
          <DialogDescription>
            These skeletons aren&apos;t used by any instance (or are copies of a
            skeleton that is). Removing them keeps training, exports and merges
            from picking the wrong one. Skeletons your instances use always stay.
          </DialogDescription>
        </DialogHeader>

        {plan && cleanupRemovalCount(plan) === 0 ? (
          <p className="text-xs text-muted-foreground">Nothing to remove.</p>
        ) : (
          <ul className="space-y-1.5 text-xs" aria-label="Skeletons to remove">
            {plan?.unused.map((sk) => (
              <li key={skeletons.indexOf(sk)} className="flex items-start gap-2">
                <Checkbox
                  id={`cleanup-${skeletons.indexOf(sk)}`}
                  checked={!unticked.has(sk)}
                  onCheckedChange={() => toggle(sk)}
                  className="mt-0.5"
                />
                <label htmlFor={`cleanup-${skeletons.indexOf(sk)}`} className="cursor-pointer">
                  <span className="font-medium text-foreground">
                    {skeletonDisplayName(sk, skeletons)}
                  </span>{" "}
                  <span className="text-muted-foreground">
                    ({nodes(sk)}) · no instances
                  </span>
                </label>
              </li>
            ))}
            {plan?.duplicates.map((d) => (
              <li key={skeletons.indexOf(d.skeleton)} className="flex items-start gap-2">
                <Checkbox
                  id={`cleanup-${skeletons.indexOf(d.skeleton)}`}
                  checked={!unticked.has(d.skeleton)}
                  onCheckedChange={() => toggle(d.skeleton)}
                  className="mt-0.5"
                />
                <label
                  htmlFor={`cleanup-${skeletons.indexOf(d.skeleton)}`}
                  className="cursor-pointer"
                >
                  <span className="font-medium text-foreground">
                    {skeletonDisplayName(d.skeleton, skeletons)}
                  </span>{" "}
                  <span className="text-muted-foreground">
                    ({nodes(d.skeleton)}) · identical to “
                    {skeletonDisplayName(d.into, skeletons)}”; its {d.instances} instance
                    {d.instances === 1 ? "" : "s"} move there
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}

        {kept.length > 0 && (
          <p className="text-xs text-muted-foreground">
            Stays: {kept.map((sk) => skeletonDisplayName(sk, skeletons)).join(", ")}
          </p>
        )}

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={close}>
            Keep all
          </Button>
          <Button
            size="sm"
            variant="destructive"
            onClick={() => void remove()}
            disabled={chosen.length === 0}
          >
            Remove {chosen.length} skeleton{chosen.length === 1 ? "" : "s"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
