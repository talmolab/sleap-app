import type { ReactNode } from "react";
import { Loader2, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { PairInvitePendingOffer } from "@/lib/protocolV1/pairInvite";
import { cn } from "@/lib/utils";

/** A worker asking to pair with SLEAP's code: who it is, its key fingerprint, Approve / Decline. */
export function PairingApprovalCard({
  offer,
  approving,
  onApprove,
  onDecline,
  className,
  testId = "pairing-approval-card",
  footer,
}: {
  offer: PairInvitePendingOffer;
  approving: boolean;
  onApprove: () => void;
  onDecline: () => void;
  className?: string;
  testId?: string;
  footer?: ReactNode;
}) {
  return (
    <div
      data-testid={testId}
      className={cn("rounded-md border border-primary/50 bg-primary/10 p-2.5 space-y-2", className)}
    >
      <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
        <ShieldCheck className="h-3.5 w-3.5 text-primary shrink-0" />
        <span>Approve pairing request?</span>
      </div>
      <div className="space-y-0.5 text-[10px]">
        <div className="flex items-center gap-1.5">
          <span className="font-medium text-foreground truncate">{offer.workerName}</span>
          {offer.ephemeral && (
            <span className="rounded bg-zinc-700/80 px-1 py-0.25 text-[9px] text-muted-foreground">
              Ephemeral
            </span>
          )}
          <span className="ml-auto rounded bg-zinc-800 px-1.5 py-0.25 text-[9px] text-muted-foreground border border-border">
            {offer.transport === "iroh" ? "iroh (remote)" : "local / SSH"}
          </span>
        </div>
        {offer.gpuSummary && (
          <div className="font-mono text-muted-foreground truncate">{offer.gpuSummary}</div>
        )}
        <div className="text-muted-foreground font-mono">
          Key fingerprint: <span className="text-foreground/90">{offer.fingerprint}</span>
        </div>
      </div>
      <div className="flex items-center gap-1.5 pt-0.5">
        <Button
          type="button"
          size="xs"
          className="flex-1 h-6 text-[11px]"
          disabled={approving}
          onClick={onApprove}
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
          onClick={onDecline}
        >
          Decline
        </Button>
      </div>
      {footer}
    </div>
  );
}
