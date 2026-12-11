/**
 * "Connecting… 3s" on a worker card: seconds since that connect attempt
 * began (`connectStore.connectingSince`, reset by every new attempt), ticking
 * once a second through ONE interval that only runs while something connects.
 */
import { useEffect, useState } from "react";
import type { LinkStatus } from "@/lib/protocolV1/managedConnection";
import type { TransportKind } from "@/lib/protocolV1/transport";

type Connection = { status: LinkStatus; route: TransportKind; since?: number };

/** While an attempt runs, the card reads as connecting, from that attempt's start. */
export function connectionWithAttempt(
  connection: { status: LinkStatus; route: TransportKind } | undefined,
  attemptSince: number | undefined,
): Connection | undefined {
  if (attemptSince === undefined) return connection;
  return { status: "connecting", route: connection?.route ?? "ws", since: attemptSince };
}

/** `Connecting…` for the first second, then `Connecting… Ns`. */
export function connectingLabel(since: number | undefined, now: number): string {
  if (since === undefined) return "Connecting…";
  const secs = Math.floor((now - since) / 1000);
  return secs >= 1 ? `Connecting… ${secs}s` : "Connecting…";
}

/**
 * The current time, refreshed every second while `active`; no timer at all
 * while it isn't.
 */
export function useTickingNow(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [active, intervalMs]);
  return now;
}
