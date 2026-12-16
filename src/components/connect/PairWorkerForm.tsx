import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronRight, Loader2, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { decodePairCode, isPairCode, PairCodeError } from "@/lib/protocolV1/pairCode";
import {
  NOT_A_CODE,
  planPairing,
  probeLocalWorker,
  type PairingCodeInfo,
  type PairingPlan,
} from "@/lib/protocolV1/pairingPlan";
import {
  CodesClient,
  getCodesUrl,
  isShortCode,
  MSG_SHORT_CODES_OFF,
  parseShortCode,
  ShortCodeError,
} from "@/lib/protocolV1/shortCode";
import { irohTransportAvailable, parseTicketIroh } from "@/lib/protocolV1/transport";
import { buildWorkerUvxCommand } from "@/lib/workerCommand";
import { useConnectStore } from "@/stores/connectStore";
import { WorkerQuickStart } from "./WorkerQuickStart";

export { remoteComputeDocsUrl, WorkerQuickStart } from "./WorkerQuickStart";

/** Default one-liner (without `--pair`) to start a local-only sleap-connect worker via uvx. */
export const WORKER_UVX_COMMAND = buildWorkerUvxCommand({ mode: "local" });
export type { WorkerQuickStartProps } from "./WorkerQuickStart";

type CodeRead = { info: PairingCodeInfo } | { error: string } | { short: string };

/**
 * What pasted text says about reaching the worker — a worker's pairing code,
 * a short code standing for one, or a legacy JSON ticket — or why it can't be
 * used (SLEAP's own code, an incomplete paste, a misspelled word, not a code).
 */
async function readCodeInfo(text: string): Promise<CodeRead> {
  const trimmed = text.trim();
  if (isShortCode(trimmed)) {
    if (!getCodesUrl()) return { error: MSG_SHORT_CODES_OFF };
    try {
      return { short: parseShortCode(trimmed).code };
    } catch (err) {
      return { error: err instanceof ShortCodeError ? err.message : NOT_A_CODE };
    }
  }
  if (isPairCode(trimmed)) {
    try {
      const t = await decodePairCode(trimmed);
      return {
        info: { nodeId: t.node_id, expiresAt: t.expires_at, addrs: t.addrs, hasRelay: !!t.iroh },
      };
    } catch (err) {
      return { error: err instanceof PairCodeError ? err.message : NOT_A_CODE };
    }
  }
  try {
    const t = JSON.parse(trimmed) as {
      node_id?: string;
      addrs?: string[];
      expires_at?: number;
      iroh?: unknown;
    };
    return {
      info: {
        nodeId: typeof t.node_id === "string" ? t.node_id : undefined,
        expiresAt: t.expires_at,
        addrs: t.addrs ?? [],
        hasRelay: !!parseTicketIroh(t.iroh)?.relayUrl,
      },
    };
  } catch {
    return { error: NOT_A_CODE };
  }
}

/**
 * How to reach the worker behind a long code a short code stood for: the
 * same decision the box makes for a pasted code, including the web app's
 * same-machine probe.
 */
async function planForLongCode(
  text: string,
  opts: { irohAvailable: boolean; addrText: string },
): Promise<PairingPlan> {
  const read = await readCodeInfo(text);
  if ("error" in read) return { kind: "error", message: read.error };
  if (!("info" in read)) return { kind: "error", message: NOT_A_CODE };
  const info = read.info;
  const probe =
    !opts.irohAvailable &&
    info.addrs.length === 0 &&
    info.hasRelay &&
    info.nodeId &&
    !opts.addrText.trim()
      ? await probeLocalWorker(info.nodeId)
      : null;
  return planPairing(info, {
    irohAvailable: opts.irohAvailable,
    addrOverride: opts.addrText,
    localProbeUrl: probe,
  });
}

function PlanLine({ plan }: { plan: PairingPlan }) {
  const [Icon, color, text] =
    plan.kind === "ready"
      ? [CheckCircle2, "text-green-400", plan.detail]
      : plan.kind === "needs-address"
        ? [AlertTriangle, "text-amber-400", plan.reason]
        : [XCircle, "text-red-400", plan.message];
  return (
    <p className={`flex items-start gap-1.5 text-[10px] ${color}`}>
      <Icon className="mt-px h-3 w-3 shrink-0" />
      <span>{text}</span>
    </p>
  );
}

export interface PairWorkerFormProps {
  /** Called right after a successful pair (ticket + address cleared already). */
  onPaired?: () => void;
  /** Called when Cancel is clicked. */
  onCancel?: () => void;
  /** Whether to show the Cancel button — hidden when this is the only way forward (no workers paired yet). */
  showCancel: boolean;
  /** Only the paste box, without the command (re-pairing a known worker with its code). */
  pasteOnly?: boolean;
  /** Inside the Add Worker window, which has its own title and frame. */
  bare?: boolean;
}

/**
 * The Add Worker screen: the command with SLEAP's code (and "Copy code
 * only") on top, and an always-visible box for a worker's code below.
 * Whichever side made the code, it is pasted on the other side.
 */

export function PairWorkerForm({
  onPaired,
  onCancel,
  showCancel,
  pasteOnly = false,
  bare = false,
}: PairWorkerFormProps) {
  const pairWithTicket = useConnectStore((s) => s.pairWithTicket);

  const [ticketText, setTicketText] = useState("");
  const [addrText, setAddrText] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [pairing, setPairing] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [codeRead, setCodeRead] = useState<CodeRead | undefined>(undefined);
  const codeInfo = codeRead && "info" in codeRead ? codeRead.info : null;
  const [probingLocal, setProbingLocal] = useState(false);
  const [localProbeUrl, setLocalProbeUrl] = useState<string | null>(null);

  const irohAvailable = irohTransportAvailable();

  useEffect(() => {
    if (!ticketText.trim()) {
      setCodeRead(undefined);
      setLocalProbeUrl(null);
      setProbingLocal(false);
      return;
    }
    let cancelled = false;
    void readCodeInfo(ticketText).then((read) => {
      if (!cancelled) setCodeRead(read);
    });
    return () => {
      cancelled = true;
    };
  }, [ticketText]);

  useEffect(() => {
    setLocalProbeUrl(null);
    if (
      irohAvailable ||
      !codeInfo ||
      codeInfo.addrs.length > 0 ||
      !codeInfo.hasRelay ||
      !codeInfo.nodeId ||
      addrText.trim().length > 0
    ) {
      setProbingLocal(false);
      return;
    }
    let cancelled = false;
    setProbingLocal(true);
    void probeLocalWorker(codeInfo.nodeId).then((url) => {
      if (!cancelled) {
        setLocalProbeUrl(url);
        setProbingLocal(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [irohAvailable, codeInfo, addrText]);

  const shortCode = codeRead && "short" in codeRead ? codeRead.short : null;
  const plan: PairingPlan | null =
    codeRead === undefined
      ? null
      : "error" in codeRead
        ? { kind: "error", message: codeRead.error }
        : "short" in codeRead
          ? {
              kind: "ready",
              transport: irohAvailable ? "iroh" : "ws",
              detail: "Short code: Pair fetches the worker's full code, then connects.",
            }
          : planPairing(codeRead.info, { irohAvailable, addrOverride: addrText, localProbeUrl });
  const showAddress =
    !shortCode && (advancedOpen || (plan?.kind === "needs-address" && !probingLocal));

  const finishPair = async (text: string, ready: Extract<PairingPlan, { kind: "ready" }>) => {
    const resolvedAddr = addrText.trim() || ready.resolvedAddr || undefined;
    await pairWithTicket(text.trim(), resolvedAddr, { transport: ready.transport });
    setTicketText("");
    setAddrText("");
    setAdvancedOpen(false);
    onPaired?.();
  };

  const handlePair = async () => {
    if (plan?.kind !== "ready") return;
    setPairing(true);
    setPairError(null);
    try {
      if (shortCode) {
        const url = getCodesUrl();
        if (!url) throw new ShortCodeError(MSG_SHORT_CODES_OFF, "off");
        // The short code is used up now, whatever happens next; the long code
        // it stood for stays valid for its own few minutes.
        const longCode = await new CodesClient(url).redeem(shortCode);
        const longPlan = await planForLongCode(longCode, { irohAvailable, addrText });
        if (longPlan.kind !== "ready") {
          // Show the long code and why it can't connect as-is (e.g. the
          // address box), exactly as if it had been pasted.
          setTicketText(longCode);
          return;
        }
        await finishPair(longCode, longPlan);
      } else {
        await finishPair(ticketText, plan);
      }
    } catch (err) {
      setPairError(err instanceof Error ? err.message : "Failed to pair with worker");
    } finally {
      setPairing(false);
    }
  };
  const codesOn = getCodesUrl() !== null;

  const pasteControls = (
          <>
            <textarea
              rows={2}
              spellCheck={false}
              value={ticketText}
              onChange={(e) => setTicketText(e.target.value)}
              placeholder={codesOn ? "7-guitarist-revenge or sleap-…" : "sleap-…"}
              aria-label="Worker's pairing code"
              className="w-full resize-none rounded-md border border-border bg-zinc-900 px-2 py-1.5 text-xs font-mono break-all focus:outline-none focus:ring-1 focus:ring-ring"
            />
            {probingLocal && (
              <p className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                Checking for this worker on this computer…
              </p>
            )}
            {!probingLocal && plan && <PlanLine plan={plan} />}
            {plan?.kind !== "needs-address" && !shortCode && (
              <button
                type="button"
                className="flex items-center gap-0.5 text-[10px] text-muted-foreground hover:text-foreground"
                onClick={() => setAdvancedOpen((o) => !o)}
              >
                <ChevronRight
                  className={`h-3 w-3 transition-transform ${showAddress ? "rotate-90" : ""}`}
                />
                Advanced: connect by address
              </button>
            )}
            {showAddress && (
              <div className="space-y-1">
                <label className="text-[10px] text-muted-foreground" htmlFor="pair-worker-address">
                  {irohAvailable
                    ? "Worker address (this computer or SSH tunnel — use remote pairing for other machines)"
                    : "Worker address (this computer or SSH tunnel)"}
                </label>
                <input
                  id="pair-worker-address"
                  type="text"
                  value={addrText}
                  onChange={(e) => setAddrText(e.target.value)}
                  placeholder="ws://127.0.0.1:9631"
                  className="w-full h-7 px-2 text-xs bg-zinc-900 border border-border rounded-md font-mono"
                />
              </div>
            )}
            {pairError && <p className="text-[10px] text-red-400">{pairError}</p>}
            <div className="flex gap-1.5">
              <Button
                size="sm"
                className="flex-1 h-7 text-xs"
                disabled={pairing || probingLocal || plan?.kind !== "ready"}
                onClick={handlePair}
              >
                {pairing ? <Loader2 className="h-3 w-3 mr-1.5 animate-spin" /> : null}
                {pairing ? "Pairing…" : "Pair"}
              </Button>
              {showCancel && pasteOnly && (
                <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={onCancel}>
                  Cancel
                </Button>
              )}
            </div>
          </>
  );

  const help = (
    <p className="text-[10px] text-muted-foreground leading-relaxed">
      The {codesOn ? "short code" : "code"}{" "}
      <code className="bg-black/30 px-1 py-0.5 rounded text-[10px] font-mono">sleap-connect serve</code>{" "}
      printed on the worker{codesOn ? " (or its long sleap-… code)" : ""}. For a fresh one, run{" "}
      <code className="bg-black/30 px-1 py-0.5 rounded text-[10px] font-mono">sleap-connect pair</code>{" "}
      there.
    </p>
  );

  if (!pasteOnly) {
    return (
      <WorkerQuickStart
        enableInvite
        bare={bare}
        onPaired={onPaired}
        onCancel={showCancel ? onCancel : undefined}
        pasteBox={
          <div data-testid="paste-worker-code" className="space-y-2">
            {help}
            {pasteControls}
          </div>
        }
      />
    );
  }

  return (
    <div className="space-y-2">
      <div
        data-testid="paste-worker-code"
        className="bg-zinc-800/50 border border-border rounded-md p-2.5 space-y-2"
      >
        <h3 className="text-[11px] font-medium text-foreground/90">
          Paste the worker&apos;s code
        </h3>

          <div className="space-y-2">
            {help}
            {pasteControls}
          </div>
      </div>
    </div>
  );
}
