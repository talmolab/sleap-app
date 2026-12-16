/**
 * `runShortCodeOffer` keeps a usable short code on screen for the whole life
 * of SLEAP's long code: a new code before the shown one expires (older ones
 * keep working until they run out), and the long code when the service can't
 * be reached.
 */
import { afterEach, beforeEach, describe, expect, it } from "../bun-test";
import {
  CODES_URL_STORAGE_KEY,
  ShortCodeError,
  type CodesClient,
  type ShortCodeOffer,
} from "@/lib/protocolV1/shortCode";
import { runShortCodeOffer, type ShortCodeOfferState } from "@/lib/protocolV1/shortCodeOffer";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await sleep(5);
  if (!predicate()) throw new Error("waitFor: condition not met in time");
}

interface FakeOffer {
  code: string;
  expiresInSecs: number;
  cancelled: boolean;
  use: () => void;
  fail: (err: unknown) => void;
  wait: () => Promise<void>;
  cancel: () => Promise<void>;
}

/** A stand-in for `CodesClient`: each `offer` makes a code that lives `lifeSecs`. */
function fakeClient(opts: { lifeSecs: number; fail?: () => unknown }) {
  const offers: FakeOffer[] = [];
  const client = {
    offer: async () => {
      const failure = opts.fail?.();
      if (failure) throw failure;
      let use!: () => void;
      let fail!: (err: unknown) => void;
      const done = new Promise<void>((res, rej) => {
        use = res;
        fail = rej;
      });
      done.catch(() => {});
      const o: FakeOffer = {
        code: `${offers.length + 1}-guitarist-revenge`,
        expiresInSecs: opts.lifeSecs,
        cancelled: false,
        use,
        fail,
        wait: () => done,
        cancel: async () => {
          o.cancelled = true;
          fail(new ShortCodeError("cancelled", "cancelled"));
        },
      };
      // Runs out by itself, like the service's TTL.
      setTimeout(() => fail(new ShortCodeError("The short code expired.", "expired")), opts.lifeSecs * 1000);
      offers.push(o);
      return o as unknown as ShortCodeOffer;
    },
  };
  return { offers, makeClient: () => client as unknown as CodesClient };
}

describe("runShortCodeOffer", () => {
  beforeEach(() => localStorage.setItem(CODES_URL_STORAGE_KEY, "http://codes.invalid"));
  afterEach(() => localStorage.removeItem(CODES_URL_STORAGE_KEY));

  const longExpiry = () => Date.now() / 1000 + 3600;

  it("is off without a service", () => {
    localStorage.setItem(CODES_URL_STORAGE_KEY, "off");
    const states: ShortCodeOfferState[] = [];
    runShortCodeOffer("sleap-long", longExpiry(), (s) => states.push(s));
    expect(states).toEqual([{ status: "off" }]);
  });

  it("shows a new code before the shown one expires, and keeps the old one working", async () => {
    const { offers, makeClient } = fakeClient({ lifeSecs: 0.4 });
    const states: ShortCodeOfferState[] = [];
    const stop = runShortCodeOffer("sleap-long", longExpiry(), (s) => states.push(s), {
      makeClient,
      refreshLeadSecs: 0.3,
    });
    await waitFor(() => offers.length >= 2);
    const ready = states.filter((s) => s.status === "ready").map((s) => (s as { code: string }).code);
    expect(ready.slice(0, 2)).toEqual(["1-guitarist-revenge", "2-guitarist-revenge"]);
    // "making" only once: a refresh swaps the code in place.
    expect(states.filter((s) => s.status === "making")).toHaveLength(1);
    // The first code was not withdrawn when the second appeared.
    expect(offers[0]!.cancelled).toBe(false);

    // A worker that copied the first code a moment ago still pairs with it.
    offers[0]!.use();
    await waitFor(() => states.at(-1)?.status === "sent");
    expect(states.at(-1)).toEqual({ status: "sent", code: "1-guitarist-revenge" });
    // Every other code on offer is withdrawn, and no more are made.
    expect(offers.slice(1).every((o) => o.cancelled)).toBe(true);
    const made = offers.length;
    await sleep(300);
    expect(offers.length).toBe(made);
    stop();
  });

  it("an older code running out leaves the newer one on screen", async () => {
    const { offers, makeClient } = fakeClient({ lifeSecs: 0.3 });
    const states: ShortCodeOfferState[] = [];
    const stop = runShortCodeOffer("sleap-long", longExpiry(), (s) => states.push(s), {
      makeClient,
      refreshLeadSecs: 0.2,
    });
    await waitFor(() => offers.length >= 3, 3000);
    // Never "off" or an error while the long code lives.
    expect(states.every((s) => s.status === "making" || s.status === "ready")).toBe(true);
    stop();
    expect(offers.every((o) => o.cancelled)).toBe(true);
  });

  it("stops making codes when the long code would expire first", async () => {
    const { offers, makeClient } = fakeClient({ lifeSecs: 600 });
    const stop = runShortCodeOffer("sleap-long", Date.now() / 1000 + 300, () => {}, {
      makeClient,
      refreshLeadSecs: 599.9,
    });
    await sleep(150);
    expect(offers).toHaveLength(1);
    stop();
  });

  it("reports unavailable (not an error) when the service can't be reached", async () => {
    const { makeClient } = fakeClient({
      lifeSecs: 600,
      fail: () => new ShortCodeError("Can't reach the pairing service.", "unreachable"),
    });
    const states: ShortCodeOfferState[] = [];
    runShortCodeOffer("sleap-long", longExpiry(), (s) => states.push(s), { makeClient });
    await waitFor(() => states.length >= 2);
    expect(states).toEqual([{ status: "making" }, { status: "unavailable" }]);
  });

  it("keeps the shown code when a refresh fails", async () => {
    let calls = 0;
    const { offers, makeClient } = fakeClient({
      lifeSecs: 0.5,
      fail: () => (++calls === 2 ? new ShortCodeError("busy", "unreachable") : null),
    });
    const states: ShortCodeOfferState[] = [];
    const stop = runShortCodeOffer("sleap-long", longExpiry(), (s) => states.push(s), {
      makeClient,
      refreshLeadSecs: 0.45,
    });
    await waitFor(() => calls >= 2);
    await sleep(20);
    expect(states.at(-1)).toEqual(expect.objectContaining({ status: "ready", code: "1-guitarist-revenge" }));
    expect(offers).toHaveLength(1);
    stop();
  });

  it("makes a fresh code after a wrong guess, up to three", async () => {
    const { offers, makeClient } = fakeClient({ lifeSecs: 600 });
    const states: ShortCodeOfferState[] = [];
    const stop = runShortCodeOffer("sleap-long", longExpiry(), (s) => states.push(s), { makeClient });
    for (let i = 1; i <= 3; i++) {
      await waitFor(() => offers.length === i);
      offers[i - 1]!.fail(new ShortCodeError("wrong words", "bad_code"));
    }
    await waitFor(() => states.at(-1)?.status === "error" && !/Making a new/.test((states.at(-1) as { message: string }).message));
    expect(offers).toHaveLength(3);
    stop();
  });
});
