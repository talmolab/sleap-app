/** beginLocalGpuHold: Rust refusals stop the job; a missing IPC doesn't. */
import { describe, it, expect, vi, beforeEach } from "../bun-test";

const calls: [string, unknown][] = [];
let beginResult: () => Promise<unknown> = async () => 7;

vi.mock("@/platform/index", () => ({ isTauri: true }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: unknown) => {
    calls.push([cmd, args]);
    if (cmd.endsWith("managed_worker_gpu_hold_begin")) return beginResult();
    return undefined;
  },
}));

const { beginLocalGpuHold } = await import("@/lib/localGpuHold");

beforeEach(() => {
  calls.length = 0;
  beginResult = async () => 7;
});

describe("beginLocalGpuHold", () => {
  it("takes the hold and releases it once", async () => {
    const hold = await beginLocalGpuHold("training");
    await hold.release();
    await hold.release();
    expect(calls).toEqual([
      ["plugin:sleap|managed_worker_gpu_hold_begin", { kind: "training" }],
      ["plugin:sleap|managed_worker_gpu_hold_end", { id: 7 }],
    ]);
  });

  it("rethrows a refusal from Rust (the job must not start)", async () => {
    beginResult = async () => {
      throw "This computer is running 1 job for SLEAP Connect, so local training can't start now";
    };
    await expect(beginLocalGpuHold("training")).rejects.toThrow(/running 1 job for SLEAP Connect/);
  });

  it("carries on without a hold when the IPC itself is missing", async () => {
    beginResult = async () => {
      throw new TypeError("window.__TAURI_INTERNALS__ is undefined");
    };
    const hold = await beginLocalGpuHold("inference");
    await hold.release();
    expect(calls.map(([c]) => c)).toEqual(["plugin:sleap|managed_worker_gpu_hold_begin"]);
  });
});
