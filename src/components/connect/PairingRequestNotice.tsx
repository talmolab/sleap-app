import { useState } from "react";
import { AlertTriangle, X } from "lucide-react";
import { useAppStore } from "@/stores/appStore";
import { useConnectStore } from "@/stores/connectStore";
import { PairingApprovalCard } from "./PairingApprovalCard";

/**
 * Pairing requests wherever you are in the app. A worker that starts with
 * SLEAP's copied code can call in after Add Worker has closed; its Approve
 * card shows here then (Add Worker shows its own while open). Nothing pairs
 * without Approve. Declining here stops listening for that code.
 */
export function PairingRequestNotice() {
  const offer = useConnectStore((s) => s.pendingInviteOffer);
  const viewers = useConnectStore((s) => s.inviteViewers);
  const pinned = useConnectStore((s) => !!s.inviteSession?.pinned);
  const inviteError = useConnectStore((s) => s.inviteError);
  const approveInviteOffer = useConnectStore((s) => s.approveInviteOffer);
  const declineInviteOffer = useConnectStore((s) => s.declineInviteOffer);
  const setConnectWindowOpen = useAppStore((s) => s.setConnectWindowOpen);
  const [approving, setApproving] = useState(false);

  if (viewers > 0) return null;

  if (offer) {
    return (
      <div className="fixed bottom-10 right-4 z-[60] w-80 rounded-lg bg-background shadow-xl" role="alert">
        <PairingApprovalCard
          testId="pairing-request-notice"
          offer={offer}
          approving={approving}
          onApprove={() => {
            setApproving(true);
            void approveInviteOffer().finally(() => setApproving(false));
          }}
          onDecline={() => void declineInviteOffer()}
          footer={
            <button
              type="button"
              className="text-[10px] text-primary hover:underline"
              onClick={() => setConnectWindowOpen(true)}
            >
              Open Connect
            </button>
          }
        />
      </div>
    );
  }

  // A kept-alive code that hit a problem (e.g. an approved worker never
  // confirmed): say so, since Add Worker isn't open to show it.
  if (pinned && inviteError) {
    return (
      <div
        role="alert"
        data-testid="pairing-request-error"
        className="fixed bottom-10 right-4 z-[60] flex w-80 items-start gap-1.5 rounded-lg border border-red-500/30 bg-background p-2.5 text-[11px] text-red-400 shadow-xl"
      >
        <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
        <span className="flex-1">{inviteError}</span>
        <button
          type="button"
          aria-label="Dismiss"
          className="text-muted-foreground hover:text-foreground"
          onClick={() => useConnectStore.setState({ inviteError: null })}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }
  return null;
}
