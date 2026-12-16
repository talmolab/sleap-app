import {
  CodesClient,
  getCodesUrl,
  ShortCodeError,
  type ShortCodeOffer,
} from "@/lib/protocolV1/shortCode";

export type ShortCodeOfferState =
  /** Short codes are off (no service URL) or there's no long code to offer. */
  | { status: "off" }
  | { status: "making" }
  /** On offer: the worker can type `code` at its prompt or `serve --pair`. */
  | { status: "ready"; code: string; expiresAt: number }
  /** The worker took it; it now dials SLEAP with the long code (Approve card). */
  | { status: "sent"; code: string }
  /**
   * The service can't be reached (down, or not deployed yet): show the long
   * code, with one plain line. Not an error the user has to act on.
   */
  | { status: "unavailable" }
  | { status: "error"; message: string };

/** Shown (muted) when short codes are on but the service can't be reached. */
export const MSG_SHORT_CODES_UNAVAILABLE = "Short codes aren't available right now, so this uses the long code.";

/** New short codes made for one long code after wrong guesses. */
const MAX_ATTEMPTS = 3;

/**
 * Make the next short code this long before the one shown expires, so the
 * code on screen (and in the commands) always has at least this much life
 * left. The previous code keeps working until it expires: a worker that
 * copied it a moment ago can still use it.
 */
export const SHORT_CODE_REFRESH_LEAD_SECS = 120;
/** After a failed refresh while the shown code still works, try again this soon. */
const REFRESH_RETRY_SECS = 20;

export interface ShortCodeOfferOptions {
  makeClient?: (url: string) => CodesClient;
  /** Overrides {@link SHORT_CODE_REFRESH_LEAD_SECS} (tests). */
  refreshLeadSecs?: number;
}

/**
 * Keep a short code on offer for SLEAP's own long code (`inviteCode`) while
 * short codes are on, reporting each change through `onState`.
 *
 * - Short codes live at most 10 minutes, SLEAP's long code an hour: before the
 *   shown code expires, a new one replaces it on screen (and in the worker
 *   commands built from it). Older codes keep working until they expire, and
 *   whichever is used first hands over the long code; the rest are withdrawn.
 * - After a wrong guess (that code is burnt) it makes a fresh one, up to
 *   `MAX_ATTEMPTS`.
 * - When the service can't be reached it reports `unavailable` (the long code
 *   is used instead).
 *
 * Returns a stop function that withdraws every code on offer.
 */
export function runShortCodeOffer(
  inviteCode: string,
  expiresAt: number,
  onState: (state: ShortCodeOfferState) => void,
  opts: ShortCodeOfferOptions | ((url: string) => CodesClient) = {},
): () => void {
  const o: ShortCodeOfferOptions = typeof opts === "function" ? { makeClient: opts } : opts;
  const url = getCodesUrl();
  if (!url) {
    onState({ status: "off" });
    return () => {};
  }
  const client = (o.makeClient ?? ((u: string) => new CodesClient(u)))(url);
  const leadSecs = o.refreshLeadSecs ?? SHORT_CODE_REFRESH_LEAD_SECS;
  const nowSecs = () => Date.now() / 1000;

  let stopped = false;
  /** Every code still on offer (the shown one and older ones not yet expired). */
  const live = new Set<ShortCodeOffer>();
  /** The code on screen. */
  let current: ShortCodeOffer | null = null;
  let badGuesses = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;

  const report = (state: ShortCodeOfferState) => {
    if (!stopped) onState(state);
  };
  const clearRefresh = () => {
    if (refreshTimer !== null) clearTimeout(refreshTimer);
    refreshTimer = null;
  };
  const withdrawAll = (except: ShortCodeOffer | null = null) => {
    for (const offer of live) if (offer !== except) void offer.cancel();
    live.clear();
  };
  const scheduleRefresh = (inSecs: number) => {
    clearRefresh();
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void make({ refresh: true });
    }, Math.max(0, inSecs) * 1000);
  };

  const make = async ({ refresh = false, note = null as string | null } = {}): Promise<void> => {
    if (stopped) return;
    const ttl = expiresAt - nowSecs();
    if (ttl < 1) return;
    if (!refresh && !note) report({ status: "making" });
    let offer: ShortCodeOffer;
    try {
      offer = await client.offer(inviteCode, ttl);
    } catch (err) {
      if (stopped) return;
      if (refresh && current && live.has(current)) {
        // The code on screen still works: keep it and try again shortly.
        scheduleRefresh(REFRESH_RETRY_SECS);
        return;
      }
      const e = err instanceof ShortCodeError ? err : null;
      if (e?.kind === "unreachable") {
        report({ status: "unavailable" });
        return;
      }
      report({ status: "error", message: `No short code: ${e?.message ?? String(err)}` });
      return;
    }
    if (stopped) {
      void offer.cancel();
      return;
    }
    live.add(offer);
    current = offer;
    const codeExpiresAt = nowSecs() + offer.expiresInSecs;
    report({ status: "ready", code: offer.code, expiresAt: codeExpiresAt });
    // A new code before this one runs out, while the long code outlives it.
    if (expiresAt - codeExpiresAt > 1) {
      scheduleRefresh(codeExpiresAt - leadSecs - nowSecs());
    } else {
      clearRefresh();
    }
    watch(offer);
  };

  const watch = (offer: ShortCodeOffer) => {
    offer.wait().then(
      () => {
        if (stopped) return;
        // The long code is on its way to the worker: nothing else is needed.
        clearRefresh();
        withdrawAll(offer);
        report({ status: "sent", code: offer.code });
        stopped = true;
      },
      (err: unknown) => {
        live.delete(offer);
        if (stopped || offer !== current) return; // An older code ran out; a newer one is shown.
        current = null;
        const e = err instanceof ShortCodeError ? err : null;
        if (e?.kind === "bad_code") {
          clearRefresh();
          badGuesses++;
          if (badGuesses >= MAX_ATTEMPTS) {
            report({ status: "error", message: e.message });
            return;
          }
          report({ status: "error", message: `${e.message} Making a new short code…` });
          void make({ note: e.message });
          return;
        }
        if (e?.kind === "expired" && expiresAt - nowSecs() > 5) {
          // Normally the refresh got there first; make one now if it didn't.
          clearRefresh();
          void make();
          return;
        }
        if (e?.kind === "expired" || e?.kind === "cancelled") {
          report({ status: "off" });
          return;
        }
        report({
          status: "error",
          message: `No short code: ${err instanceof Error ? err.message : String(err)}`,
        });
      },
    );
  };

  void make();

  return () => {
    stopped = true;
    clearRefresh();
    current = null;
    withdrawAll();
  };
}
