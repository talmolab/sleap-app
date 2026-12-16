/**
 * Short codes in Add Worker: the paste box redeems a worker's short code and
 * pairs with the long code it stood for, and SLEAP's own code gets a short
 * code next to "Copy code only". The mailbox is the in-memory
 * `FakeCodesService` behind `fetch`; short codes are on only where a test
 * sets the `sleap.codesUrl` override.
 */
import { afterEach, beforeEach, describe, expect, it } from "../bun-test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { __resetSharedInviteSession, useConnectStore, type ConnectOptions } from "@/stores/connectStore";
import { PairWorkerForm } from "@/components/connect/PairWorkerForm";
import {
  CODES_URL_STORAGE_KEY,
  CodesClient,
  MSG_SHORT_CODES_OFF,
} from "@/lib/protocolV1/shortCode";
import { EVEN_WORDS } from "@/lib/protocolV1/shortCodeWords";
import { MSG_SHORT_CODES_UNAVAILABLE } from "@/lib/protocolV1/shortCodeOffer";
import { buildPairCode, fakeBytes } from "./buildPairCode";
import { FakeCodesService } from "./fakeCodesService";

let fake: FakeCodesService;
const realFetch = globalThis.fetch;

beforeEach(() => {
  fake = new FakeCodesService();
});

afterEach(() => {
  cleanup();
  // A code a worker took stays alive (pinned) after the form closes: end it.
  __resetSharedInviteSession();
  localStorage.removeItem(CODES_URL_STORAGE_KEY);
  globalThis.fetch = realFetch;
});

function turnOn() {
  localStorage.setItem(CODES_URL_STORAGE_KEY, fake.url);
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    fake.fetch(String(input), init)) as typeof fetch;
}

const box = () => screen.getByLabelText("Worker's pairing code");
const paste = (text: string) => fireEvent.change(box(), { target: { value: text } });
const inAnHour = () => Math.floor(Date.now() / 1000) + 3600;

function trackedPair() {
  const calls: Array<[string, string | undefined, ConnectOptions | undefined]> = [];
  const fn = async (t: string, a?: string, o?: ConnectOptions) => {
    calls.push([t, a, o]);
  };
  return { fn, calls };
}

async function workerCode() {
  return buildPairCode({
    nodeId: fakeBytes(32),
    secret: fakeBytes(16, 101),
    expiresAt: inAnHour(),
    addrs: [{ ip: [192, 168, 1, 42], port: 9631 }],
  });
}

const client = () => new CodesClient(fake.url, { fetch: fake.fetch, pollWaitSecs: 1 });

describe("paste box", () => {
  it("says short codes are off when no service is set", async () => {
    render(<PairWorkerForm showCancel={false} pasteOnly />);
    paste("7-guitarist-revenge");
    await waitFor(() => expect(screen.getByText(MSG_SHORT_CODES_OFF)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Pair" })).toBeDisabled();
  });

  it("names a misspelled word before using the code", async () => {
    turnOn();
    render(<PairWorkerForm showCancel={false} pasteOnly />);
    paste("7-guitarist-revenj");
    await waitFor(() => expect(screen.getByText(/'revenj' isn't one of the code's words/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Pair" })).toBeDisabled();
    expect(fake.claims).toBe(0);
  });

  it("redeems a worker's short code and pairs with its long code", async () => {
    turnOn();
    const { fn, calls } = trackedPair();
    useConnectStore.setState({ pairWithTicket: fn });
    const long = await workerCode();
    const offer = await client().offer(long, 60); // The worker's side.
    const sent = offer.wait();
    render(<PairWorkerForm showCancel={false} pasteOnly />);
    expect(box()).toHaveAttribute("placeholder", "7-guitarist-revenge or sleap-…");

    paste(offer.code.replace(/-/g, " "));
    await waitFor(() => expect(screen.getByText(/Short code: Pair fetches/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Pair" }));

    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0][0]).toBe(long);
    expect(calls[0][2]?.transport).toBe("ws");
    await sent;
  });

  it("shows why when the words are wrong, and the code is used up", async () => {
    turnOn();
    const { fn, calls } = trackedPair();
    useConnectStore.setState({ pairWithTicket: fn });
    const offer = await client().offer(await workerCode(), 60);
    const sent = offer.wait().catch((e: Error) => e);
    const [n, odd, even] = offer.code.split("-");
    render(<PairWorkerForm showCancel={false} pasteOnly />);

    paste(`${n}-${odd}-${EVEN_WORDS.find((w) => w !== even)}`);
    await waitFor(() => expect(screen.getByRole("button", { name: "Pair" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Pair" }));

    await waitFor(() => expect(screen.getByText(/That code didn't match/)).toBeInTheDocument());
    expect(calls).toEqual([]);
    expect(((await sent) as { kind?: string }).kind).toBe("bad_code");
  });
});

describe("SLEAP's own code", () => {
  it("has no short code when short codes are off", async () => {
    render(<PairWorkerForm showCancel={false} />);
    await waitFor(() =>
      expect(screen.getByTestId("worker-uvx-command").textContent).toMatch(/--pair sleap-/),
    );
    expect(screen.queryByTestId("sleap-short-code")).not.toBeInTheDocument();
  });

  it("gets a short code that hands the worker SLEAP's long code", async () => {
    turnOn();
    render(<PairWorkerForm showCancel={false} />);
    await waitFor(() =>
      expect(screen.getByTestId("sleap-short-code").textContent).toMatch(/\d+-[a-z]+-[a-z]+/),
    );
    const short = /(\d+-[a-z]+-[a-z]+)/.exec(screen.getByTestId("sleap-short-code").textContent!)![1];
    const long = await client().redeem(short); // The worker's side.
    expect(long).toBe(useConnectStore.getState().inviteSession!.inviteCode);
    await waitFor(() =>
      expect(screen.getByText("The worker took the short code and is connecting.")).toBeInTheDocument(),
    );
  });

  it("puts SLEAP's short code, not the long one, in the start commands", async () => {
    turnOn();
    render(<PairWorkerForm showCancel={false} />);
    await waitFor(() =>
      expect(screen.getByTestId("sleap-short-code").textContent).toMatch(/\d+-[a-z]+-[a-z]+/),
    );
    const short = /(\d+-[a-z]+-[a-z]+)/.exec(screen.getByTestId("sleap-short-code").textContent!)![1];
    expect(screen.getByTestId("worker-uvx-command").textContent).toMatch(new RegExp(`--pair ${short}$`));
    fireEvent.click(screen.getByRole("tab", { name: /Keep running in the background/ }));
    expect(screen.getByTestId("worker-background-command").textContent).toMatch(
      new RegExp(`serve --local-only --background --pair ${short}$`),
    );
    expect(document.body.textContent).not.toContain("--pair sleap-");
  });

  it("uses the long code, with one plain line, when the service can't be reached", async () => {
    localStorage.setItem(CODES_URL_STORAGE_KEY, "http://127.0.0.1:9");
    globalThis.fetch = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    render(<PairWorkerForm showCancel={false} />);
    await waitFor(() =>
      expect(screen.getByTestId("short-code-unavailable")).toHaveTextContent(MSG_SHORT_CODES_UNAVAILABLE),
    );
    expect(screen.getByTestId("worker-uvx-command").textContent).toMatch(/--pair sleap-/);
    // Not an error: no alert, no "No short code:" text.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain("No short code");
    expect(screen.getByTestId("invite-status")).toHaveTextContent(/Your code works for \d+ more min/);
  });

  it("withdraws the short code when the form closes", async () => {
    turnOn();
    const { unmount } = render(<PairWorkerForm showCancel={false} />);
    await waitFor(() =>
      expect(screen.getByTestId("sleap-short-code").textContent).toMatch(/\d+-[a-z]+-[a-z]+/),
    );
    const short = /(\d+-[a-z]+-[a-z]+)/.exec(screen.getByTestId("sleap-short-code").textContent!)![1];
    unmount();
    await waitFor(() => expect(fake.plates.size).toBe(0));
    let kind = "";
    try {
      await client().redeem(short);
    } catch (e) {
      kind = (e as { kind: string }).kind;
    }
    expect(kind).toBe("no_such_code");
  });
});

describe("SLEAP's own code, over time", () => {
  it("gets a new short code when the old one expires before the long code", async () => {
    turnOn();
    render(<PairWorkerForm showCancel={false} />);
    const codeNow = () =>
      /(\d+-[a-z]+-[a-z]+)/.exec(screen.queryByTestId("sleap-short-code")?.textContent ?? "")?.[1];
    await waitFor(() => expect(codeNow()).toBeTruthy());
    const first = codeNow()!;
    fake.expireNow([...fake.sessions.keys()][0]);
    await waitFor(() => expect(codeNow() && codeNow() !== first).toBe(true), { timeout: 5000 });
  });
});
