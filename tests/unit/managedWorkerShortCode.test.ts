/**
 * Share this computer: "Copy pairing code" hands out a short code for the
 * worker's code when short codes are on, and the long code when they're off
 * or the service can't be reached. The mailbox is the in-memory
 * `FakeCodesService` behind `fetch`.
 */
import { afterEach, beforeEach, describe, expect, it } from "../bun-test";
import {
  resetManagedWorkerBackend,
  setManagedWorkerBackend,
  useManagedWorkerStore,
  type ManagedWorkerBackend,
} from "@/stores/managedWorkerStore";
import { CODES_URL_STORAGE_KEY, CodesClient } from "@/lib/protocolV1/shortCode";
import { FakeCodesService } from "./fakeCodesService";

const LONG = "sleap-workerlongcodeforsharethiscomputer";
const realFetch = globalThis.fetch;
let fake: FakeCodesService;

function backend(): ManagedWorkerBackend {
  return {
    async pairCode() {
      return { code: LONG, expires_at: Math.floor(Date.now() / 1000) + 600, node_id: "n1" };
    },
    async stop() {
      return { state: "stopped", error: null };
    },
  } as unknown as ManagedWorkerBackend;
}

beforeEach(() => {
  fake = new FakeCodesService();
  setManagedWorkerBackend(backend());
  useManagedWorkerStore.setState({ pairCode: null, pairCodeBusy: false });
});

afterEach(async () => {
  // Withdraws the short code on offer.
  await useManagedWorkerStore.getState().stop();
  expect(useManagedWorkerStore.getState().pairShortCode).toEqual({ status: "off" });
  resetManagedWorkerBackend();
  localStorage.removeItem(CODES_URL_STORAGE_KEY);
  globalThis.fetch = realFetch;
});

function turnOn() {
  localStorage.setItem(CODES_URL_STORAGE_KEY, fake.url);
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    fake.fetch(String(input), init)) as typeof fetch;
}

describe("Share this computer: short codes", () => {
  it("copies a short code that stands for the worker's code", async () => {
    turnOn();
    const text = await useManagedWorkerStore.getState().fetchPairCodeText();
    expect(text).toMatch(/^\d+-[a-z]+-[a-z]+$/);
    const st = useManagedWorkerStore.getState().pairShortCode;
    expect(st).toEqual(expect.objectContaining({ status: "ready", code: text }));
    // Another device typing it gets the worker's long code.
    const fetchFn = (input: string, init?: RequestInit) => fake.fetch(input, init);
    expect(await new CodesClient(fake.url, { fetch: fetchFn }).redeem(text!)).toBe(LONG);
  });

  it("copies the long code when short codes are off", async () => {
    localStorage.setItem(CODES_URL_STORAGE_KEY, "off");
    expect(await useManagedWorkerStore.getState().fetchPairCodeText()).toBe(LONG);
    expect(useManagedWorkerStore.getState().pairShortCode).toEqual({ status: "off" });
  });

  it("copies the long code, quietly, when the service can't be reached", async () => {
    localStorage.setItem(CODES_URL_STORAGE_KEY, "http://127.0.0.1:9");
    globalThis.fetch = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    expect(await useManagedWorkerStore.getState().fetchPairCodeText()).toBe(LONG);
    expect(useManagedWorkerStore.getState().pairShortCode).toEqual({ status: "unavailable" });
  });
});
