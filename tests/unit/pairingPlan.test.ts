import { describe, it, expect } from "../bun-test";
import { planPairing, preferredTransport } from "@/lib/protocolV1/pairingPlan";

const NOW = 1_000_000;
const code = (o: Partial<{ addrs: string[]; hasRelay: boolean; expiresAt: number }> = {}) => ({
  addrs: [],
  hasRelay: false,
  expiresAt: NOW + 300,
  ...o,
});

describe("planPairing", () => {
  it("desktop + relay → iroh", () => {
    expect(planPairing(code({ hasRelay: true }), { irohAvailable: true, now: NOW })).toMatchObject({
      kind: "ready",
      transport: "iroh",
    });
  });

  it("an address in the code → ws, in either app", () => {
    for (const irohAvailable of [true, false]) {
      expect(
        planPairing(code({ addrs: ["ws://10.0.0.1:9631"] }), { irohAvailable, now: NOW }),
      ).toMatchObject({ kind: "ready", transport: "ws" });
    }
  });

  it("a typed address wins over everything", () => {
    expect(
      planPairing(code({ hasRelay: true }), {
        irohAvailable: true,
        addrOverride: " ws://1.2.3.4:9631 ",
        now: NOW,
      }),
    ).toEqual({
      kind: "ready",
      transport: "ws",
      detail: "Connects to ws://1.2.3.4:9631.",
      resolvedAddr: "ws://1.2.3.4:9631",
    });
  });

  it("browser + relay only + matched local probe → ready over localhost WS", () => {
    const plan = planPairing(code({ hasRelay: true }), {
      irohAvailable: false,
      localProbeUrl: "ws://127.0.0.1:9631",
      now: NOW,
    });
    expect(plan).toEqual({
      kind: "ready",
      transport: "ws",
      detail: "Found this worker on this computer (ws://127.0.0.1:9631).",
      resolvedAddr: "ws://127.0.0.1:9631",
    });
  });

  it("browser + relay only without local probe → needs-address with honest desktop/localhost guidance", () => {
    const plan = planPairing(code({ hasRelay: true }), { irohAvailable: false, now: NOW });
    expect(plan.kind).toBe("needs-address");
    expect(plan.kind === "needs-address" && plan.reason).toMatch(/web version/);
    expect(plan.kind === "needs-address" && plan.reason).toMatch(/127\.0\.0\.1:9631/);
    expect(plan.kind === "needs-address" && plan.reason).toMatch(/desktop app/);
  });

  it("nothing to dial → needs an address, and says the worker may not be running", () => {
    const plan = planPairing(code(), { irohAvailable: true, now: NOW });
    expect(plan.kind === "needs-address" && plan.reason).toMatch(/sleap-connect serve/);
  });

  it("an expired code is an error, whatever it carries", () => {
    const plan = planPairing(code({ hasRelay: true, expiresAt: NOW - 120 }), {
      irohAvailable: true,
      now: NOW,
    });
    expect(plan).toMatchObject({ kind: "error" });
    expect(plan.kind === "error" && plan.message).toBe("This code expired. Get a fresh one from the worker.");
  });
});

describe("preferredTransport", () => {
  it("iroh when available and the worker has iroh info, else its address, else nothing", () => {
    expect(preferredTransport({ iroh: {}, addrs: ["ws://x"] }, true)).toBe("iroh");
    expect(preferredTransport({ iroh: {}, addrs: ["ws://x"] }, false)).toBe("ws");
    expect(preferredTransport({ addrs: ["ws://x"] }, true)).toBe("ws");
    expect(preferredTransport({ iroh: {}, addrs: [] }, false)).toBeNull();
  });
});
