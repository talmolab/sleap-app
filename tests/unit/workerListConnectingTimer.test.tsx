/**
 * "Connecting… Ns" on a worker card: seconds since that connect attempt
 * began, ticking through one interval that exists only while a worker is
 * connecting.
 */
import { describe, it, expect, afterEach, beforeEach } from "../bun-test";
import { render, screen, cleanup, act } from "@testing-library/react";
import { useConnectStore, type PairedWorker } from "@/stores/connectStore";
import { WorkerList, classifyWorkerStatus } from "@/components/connect/WorkerList";
import { connectingLabel, connectionWithAttempt } from "@/components/connect/connectingTimer";

const A: PairedWorker = { nodeId: "a", label: "gpu-box", addrs: ["ws://a:1"], pairedAt: "2026-12-08T00:00:00Z" };
const B: PairedWorker = { nodeId: "b", label: "laptop", addrs: ["ws://b:1"], pairedAt: "2026-12-08T00:00:00Z" };

const T0 = 1_800_000_000_000;
let clock = T0;
const realNow = Date.now;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
let intervals: Map<number, () => void>;
let nextId = 1;

beforeEach(() => {
  clock = T0;
  intervals = new Map();
  Date.now = () => clock;
  globalThis.setInterval = ((fn: () => void) => {
    const id = nextId++;
    intervals.set(id, fn);
    return id;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((id: number) => {
    intervals.delete(id);
  }) as unknown as typeof clearInterval;
  useConnectStore.setState({
    pairedWorkers: [A, B],
    connections: {},
    connectingSince: {},
    workerErrors: {},
    workerInfo: {},
    selectedWorkerId: null,
  });
});

afterEach(() => {
  cleanup();
  Date.now = realNow;
  globalThis.setInterval = realSetInterval;
  globalThis.clearInterval = realClearInterval;
});

/** Advance the fake clock and fire the running interval(s). */
function tick(ms: number) {
  clock += ms;
  act(() => {
    for (const fn of intervals.values()) fn();
  });
}

describe("connectingLabel", () => {
  it("shows whole seconds from the first full second on", () => {
    expect(connectingLabel(undefined, T0)).toBe("Connecting…");
    expect(connectingLabel(T0, T0 + 999)).toBe("Connecting…");
    expect(connectingLabel(T0, T0 + 1000)).toBe("Connecting… 1s");
    expect(connectingLabel(T0, T0 + 12_345)).toBe("Connecting… 12s");
  });

  it("classifyWorkerStatus uses the attempt's start", () => {
    const s = classifyWorkerStatus({ status: "connecting", route: "ws", since: T0 }, null, false, false, T0 + 2500);
    expect(s.label).toBe("Connecting… 2s");
    expect(s.bucket).toBe("offline");
  });
});

describe("connectionWithAttempt", () => {
  it("reads as connecting from the attempt's start, keeping the route", () => {
    expect(connectionWithAttempt({ status: "offline", route: "iroh" }, T0)).toEqual({
      status: "connecting",
      route: "iroh",
      since: T0,
    });
    const idle = { status: "connected" as const, route: "ws" as const };
    expect(connectionWithAttempt(idle, undefined)).toBe(idle);
    expect(connectionWithAttempt(undefined, undefined)).toBeUndefined();
  });
});

describe("WorkerList connecting timer", () => {
  it("runs no timer while nothing connects", () => {
    useConnectStore.setState({ connections: { a: { status: "connected", route: "ws" } } });
    render(<WorkerList selectedId={null} onSelect={() => {}} />);
    expect(intervals.size).toBe(0);
  });

  it("ticks each second with one interval, resets on a new attempt, and stops when done", () => {
    useConnectStore.setState({ connectingSince: { a: T0, b: T0 } });
    render(<WorkerList selectedId={null} onSelect={() => {}} />);
    // Two workers connecting, one interval.
    expect(intervals.size).toBe(1);
    expect(screen.getAllByText("Connecting…")).toHaveLength(2);

    tick(1000);
    expect(screen.getAllByText("Connecting… 1s")).toHaveLength(2);
    tick(1000);
    expect(screen.getAllByText("Connecting… 2s")).toHaveLength(2);

    // A new attempt for "a" counts from its own start.
    act(() => useConnectStore.setState((s) => ({ connectingSince: { ...s.connectingSince, a: clock } })));
    tick(1000);
    expect(screen.getByText("Connecting… 1s")).toBeTruthy();
    expect(screen.getByText("Connecting… 3s")).toBeTruthy();

    // Both attempts end: the interval goes away.
    act(() =>
      useConnectStore.setState({
        connectingSince: {},
        connections: { a: { status: "connected", route: "ws" } },
      }),
    );
    expect(intervals.size).toBe(0);
    expect(screen.queryByText(/Connecting…/)).toBeNull();
  });
});
