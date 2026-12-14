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
  | { status: "error"; message: string };

/** New short codes made for one long code after wrong guesses. */
const MAX_ATTEMPTS = 3;

/**
 * Keep a short code on offer for SLEAP's own long code (`inviteCode`) while
 * short codes are on, reporting each change through `onState`. When a short
 * code expires before the long code, a new one replaces it. After a wrong
 * guess (the code is burnt) it makes a fresh one, up to `MAX_ATTEMPTS`.
 * Returns a stop function that withdraws the code on offer.
 */
export function runShortCodeOffer(
  inviteCode: string,
  expiresAt: number,
  onState: (state: ShortCodeOfferState) => void,
  makeClient: (url: string) => CodesClient = (url) => new CodesClient(url),
): () => void {
  const url = getCodesUrl();
  if (!url) {
    onState({ status: "off" });
    return () => {};
  }
  let stopped = false;
  let current: ShortCodeOffer | null = null;
  const client = makeClient(url);
  const report = (state: ShortCodeOfferState) => {
    if (!stopped) onState(state);
  };

  void (async () => {
    let note: string | null = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS && !stopped; attempt++) {
      const ttl = expiresAt - Date.now() / 1000;
      if (ttl < 1) break;
      if (!note) report({ status: "making" });
      try {
        current = await client.offer(inviteCode, ttl);
        if (stopped) {
          await current.cancel();
          return;
        }
        report({
          status: "ready",
          code: current.code,
          expiresAt: Date.now() / 1000 + current.expiresInSecs,
        });
        await current.wait();
        report({ status: "sent", code: current.code });
        return;
      } catch (err) {
        if (stopped) return;
        const e = err instanceof ShortCodeError ? err : null;
        if (e?.kind === "bad_code") {
          note = e.message;
          report({ status: "error", message: `${e.message} Making a new short code…` });
          continue;
        }
        if (e?.kind === "expired" && expiresAt - Date.now() / 1000 > 5) {
          // A short code lives <= 10 min, SLEAP's long code longer: make a
          // new short code (not a retry, so it doesn't count).
          attempt--;
          continue;
        }
        if (e?.kind === "expired" || e?.kind === "cancelled") {
          report({ status: "off" });
          return;
        }
        report({
          status: "error",
          message: `No short code: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
    }
    if (note) report({ status: "error", message: note });
  })();

  return () => {
    stopped = true;
    void current?.cancel();
  };
}
