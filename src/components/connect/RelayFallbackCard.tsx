/**
 * Fallback card shown when a bulk transfer (> 5 MB) is attempted over a
 * relayed iroh connection (`connectionPath === "relayed"`).
 *
 * Offers the 3 fast paths (SLEAP Share `slp.sh`, files already on the worker,
 * SSH tunnel `--local-only`), plus an explicit "Transfer anyway (slow)" escape
 * hatch up to 50 MB.
 */
import { useState } from "react";
import { AlertTriangle, Check, Copy, FolderOpen, Share2, Terminal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatBytes } from "@/lib/modelStats";
import {
  RELAY_BULK_HARD_LIMIT_BYTES,
  RELAY_BULK_SOFT_LIMIT_BYTES,
  type RelayTransferDecision,
} from "@/lib/protocolV1/relayGuard";
import { buildSshTunnelCommand } from "@/lib/workerCommand";

export interface RelayFallbackCardProps {
  direction: "upload" | "download";
  workerLabel: string;
  decision: Exclude<RelayTransferDecision, { kind: "allow" }>;
  /** Optional handler to open SLEAP Share upload dialog (for upload flow). */
  onUploadToShare?: () => void;
  /** Optional handler to switch to worker-side file selection. */
  onUseWorkerFiles?: () => void;
  /** Optional escape hatch called when user clicks "Transfer anyway (slow)" (only offered <= 50 MB). */
  onTransferAnyway?: () => void;
  /** Optional dismiss/cancel callback. */
  onCancel?: () => void;
}

function formatDuration(secs: number): string {
  if (secs < 60) return `~${secs}s`;
  const mins = Math.ceil(secs / 60);
  return `~${mins} min`;
}

export function RelayFallbackCard({
  direction,
  workerLabel,
  decision,
  onUploadToShare,
  onUseWorkerFiles,
  onTransferAnyway,
  onCancel,
}: RelayFallbackCardProps) {
  const [copiedSsh, setCopiedSsh] = useState(false);
  const sshCmd = buildSshTunnelCommand();

  const handleCopySsh = async () => {
    if (!navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(sshCmd);
      setCopiedSsh(true);
      setTimeout(() => setCopiedSsh(false), 1500);
    } catch {
      // Clipboard unavailable — select-all still allows manual copy.
    }
  };

  const isHardBlocked = decision.kind === "block-hard";
  const verb = direction === "upload" ? "upload" : "download";

  return (
    <div
      data-testid="relay-fallback-card"
      className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 space-y-2 text-[11px] text-left"
    >
      <div className="flex items-start gap-1.5 text-amber-300 font-medium">
        <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
        <div>
          <div>
            Relayed connection — {formatBytes(decision.bytes)} {verb} blocked
            {decision.relayHost ? ` (${decision.relayHost})` : ""}
          </div>
          <p className="text-[10px] font-normal text-amber-200/80 mt-0.5 leading-snug">
            {isHardBlocked
              ? `Transfers over ${formatBytes(RELAY_BULK_HARD_LIMIT_BYTES)} cannot run through the rate-limited relay. Choose a faster option below:`
              : `Direct P2P couldn't be established, so traffic is capped at ~64 KiB/s (default limit ${formatBytes(RELAY_BULK_SOFT_LIMIT_BYTES)}). Choose a faster option:`}
          </p>
        </div>
      </div>

      <ol className="space-y-1.5 text-[10px] text-foreground/90 pl-1">
        <li className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5">
            <Share2 className="h-3 w-3 text-primary shrink-0" />
            <span>
              <strong>1. Upload via SLEAP Share (slp.sh)</strong> — {workerLabel} downloads directly
              at full speed.
            </span>
          </span>
          {onUploadToShare && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="h-5 text-[10px] shrink-0"
              onClick={onUploadToShare}
            >
              Upload…
            </Button>
          )}
        </li>

        <li className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5">
            <FolderOpen className="h-3 w-3 text-primary shrink-0" />
            <span>
              <strong>2. Use files already on {workerLabel}</strong> — skip transferring data over
              the relay.
            </span>
          </span>
          {onUseWorkerFiles && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="h-5 text-[10px] shrink-0"
              onClick={onUseWorkerFiles}
            >
              Use worker files
            </Button>
          )}
        </li>

        <li className="space-y-1">
          <div className="flex items-center gap-1.5">
            <Terminal className="h-3 w-3 text-primary shrink-0" />
            <span>
              <strong>3. Switch to an SSH tunnel</strong> (start worker with{" "}
              <code className="font-mono bg-black/30 px-1 rounded">--local-only</code>):
            </span>
          </div>
          <div className="flex items-center gap-1 pl-4">
            <code
              data-testid="relay-fallback-ssh-cmd"
              className="min-w-0 flex-1 select-all break-all rounded bg-black/30 px-1.5 py-0.5 font-mono text-[10px] text-foreground/90"
            >
              {sshCmd}
            </code>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-5 w-5 shrink-0"
              title={copiedSsh ? "Copied" : "Copy SSH tunnel command"}
              aria-label={copiedSsh ? "Copied SSH command" : "Copy SSH tunnel command"}
              onClick={() => void handleCopySsh()}
            >
              {copiedSsh ? (
                <Check className="h-3 w-3 text-green-500" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
            </Button>
          </div>
        </li>
      </ol>

      {(onTransferAnyway || onCancel) && (
        <div className="flex items-center justify-end gap-1.5 pt-1 border-t border-amber-500/20">
          {onCancel && (
            <Button type="button" size="xs" variant="ghost" className="h-6 text-[10px]" onClick={onCancel}>
              Cancel
            </Button>
          )}
          {!isHardBlocked && onTransferAnyway && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="h-6 text-[10px] border-amber-500/40 text-amber-200 hover:bg-amber-500/20"
              onClick={onTransferAnyway}
            >
              Transfer anyway (slow, {formatDuration(decision.estimatedSeconds)})
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
